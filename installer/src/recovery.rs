use crate::{
    adb::{Result, Target, require_success},
    device::{PACKAGE, digest, message, new_folder},
    production::{self, Identity, ScratchFile, Trust, field, is_sha256, safe_id},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const BOOT_TOOL: &str = include_str!("../../android/open-voyah-controls/tools/configure-boot.sh");
const RUNTIME: &str = include_str!("../../android/open-voyah-controls/dist/FRIDA_RUNTIME.json");
const MAX_BOOT: usize = 262_144;
// Match LocalSettingsArchive.MAX_BYTES in Controls.
const MAX_SETTINGS_EXPORT: usize = 3 * 1024 * 1024;

const DETACH_BUTTONS: &str = r#"set -e
[ "$(getprop ro.build.fingerprint)" = "$1" ]
[ "$(getprop ro.serialno)" = "$2" ]
[ "$(am get-current-user)" = 0 ]
services=$(settings --user 0 get secure enabled_accessibility_services)
[ "$services" != null ] || services=
others=
saved_ifs=$IFS
IFS=:
for service in $services; do
    case "$service" in
        org.openvoyah.controls/org.openvoyah.controls.ButtonAccessibilityService|org.openvoyah.controls/.ButtonAccessibilityService|'') ;;
        *) others="${others:+$others:}$service";;
    esac
done
IFS=$saved_ifs
if [ "$others" != "$services" ]; then
    settings --user 0 put secure enabled_accessibility_services "$others"
    # Let the framework unbind the old UID before removing its package.
    sleep 1
fi
actual=$(settings --user 0 get secure enabled_accessibility_services)
[ "$actual" != null ] || actual=
[ "$actual" = "$others" ]
printf 'OVC_BUTTONS_DETACHED\n'
"#;

fn detach_buttons(target: &Target<'_>, identity: &Identity) -> Result<()> {
    let result = target.script(
        DETACH_BUTTONS,
        &[&identity.fingerprint, &identity.serial],
        15,
    )?;
    if result != "OVC_BUTTONS_DETACHED" {
        return Err(
            "The button service did not confirm detachment. The APK was not removed.".into(),
        );
    }
    identity.recheck(target)
}

fn boot(target: &Target<'_>, identity: &Identity, mode: &str, sha: Option<&str>) -> Result<String> {
    production::require_root(target)?;
    let args: Vec<_> = [mode, &identity.fingerprint, &identity.serial]
        .into_iter()
        .chain(sha)
        .collect();
    target.script(BOOT_TOOL, &args, 120)
}

pub fn device_status(target: &Target<'_>, trust: &Trust) -> Result<String> {
    let identity = Identity::read(target)?;
    let installed = if production::apk_path(target, PACKAGE)?.is_some() {
        "Installed"
    } else {
        "Absent"
    };
    let review = if production::has_review(&identity, trust) {
        "Profile listed (OEM APK verification runs during activation)"
    } else {
        "No exact reviewed firmware profile"
    };
    let hook_status = match boot(target, &identity, "status", None) {
        Ok(status) => {
            let marker = field(&status, "OVC_BOOT_ENTRY")?;
            let blocked = field(&status, "OVC_RECOVERY_BLOCKED")?;
            let legacy = field(&status, "OVC_LEGACY_STATE")?;
            let ready = field(&status, "OVC_READY_CHANNELS").unwrap_or("Unverified");
            let access = field(&status, "OVC_ACCESS").unwrap_or("Unverified");
            let inactive = field(&status, "OVC_ROLLBACK_INERT")? == "yes";
            format!(
                "Local root channel: {access}\r\nReady channels: {}\r\nInactive setup: {}\r\nBoot entry: {marker}\r\nRecovery block: {blocked}\r\nLegacy setup: {legacy}",
                if ready.is_empty() { "None reported" } else { ready },
                if inactive { "Verified" } else { "Active or recovery incomplete" },
            )
        }
        Err(_) => "Boot and Frida state: Unverified. Check the authorized root session and retry Device status.".into(),
    };
    let youtube = match production::installed_version(target, production::YOUTUBE_PACKAGE) {
        Ok(Some(version)) => format!("Installed, version {version}"),
        Ok(None) => "Absent".into(),
        Err(_) => "Unverified".into(),
    };
    Ok(format!(
        "Controls APK (Android user 0): {installed}\r\nYouTube app (Android user 0): {youtube}\r\n{hook_status}\r\nProduction review: {review}\r\nProduct: {}\r\nAndroid SDK: {} • {}\r\nBuild: {}\r\nHardware serial: {}",
        identity.product, identity.sdk, identity.abi, identity.fingerprint, identity.serial,
    ))
}

/// The parts of `configure-boot.sh status` the turnkey cycle acts on.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct BootStatus {
    pub entry: String,
    pub access: String,
    pub blocked: bool,
    pub legacy: String,
    pub inert: bool,
    pub ready: Vec<String>,
    /// The receipt pins Controls by its signer, so the running supervisor keeps the activation across an update of
    /// the app that has the same signer and is not older than [`Self::sealed_version`].
    pub live_update: bool,
    pub sealed_version: Option<u64>,
}

impl BootStatus {
    pub fn parse(output: &str) -> Result<Self> {
        Ok(Self {
            entry: field(output, "OVC_BOOT_ENTRY")?.into(),
            access: field(output, "OVC_ACCESS").unwrap_or("unknown").into(),
            blocked: field(output, "OVC_RECOVERY_BLOCKED")? == "yes",
            legacy: field(output, "OVC_LEGACY_STATE")?.into(),
            inert: field(output, "OVC_ROLLBACK_INERT")? == "yes",
            ready: field(output, "OVC_READY_CHANNELS")
                .unwrap_or("")
                .split(',')
                .filter(|item| !item.is_empty())
                .map(str::to_owned)
                .collect(),
            live_update: field(output, "OVC_LIVE_UPDATE").is_ok_and(|value| value == "yes"),
            sealed_version: field(output, "OVC_SEALED_VERSION")
                .ok()
                .and_then(|value| value.parse().ok()),
        })
    }

    /// Whether Android may replace Controls with version `code` while its agents run: the activation is in force,
    /// the receipt pins the signer and `code` is not below the sealed floor. The signer itself is compared earlier.
    pub fn accepts_live_update(&self, code: u64) -> bool {
        self.live_update
            && !self.blocked
            && self.entry == "present"
            && self.sealed_version.is_some_and(|floor| code >= floor)
    }

    pub fn has(&self, channel: &str) -> bool {
        self.ready.iter().any(|item| item == channel)
    }
}

pub fn boot_status(target: &Target<'_>, identity: &Identity) -> Result<BootStatus> {
    BootStatus::parse(&boot(target, identity, "status", None)?)
}

/// The newest PC boot backup that matches this exact unit and build, if any.
pub fn latest_backup(store: &Path, identity: &Identity) -> Option<PathBuf> {
    let mut folders: Vec<_> = fs::read_dir(store.join("backups"))
        .ok()?
        .filter_map(std::result::Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("boot-backup-"))
        })
        .collect();
    folders.sort();
    folders
        .into_iter()
        .rev()
        .find(|folder| load_pc_backup(folder, identity).is_ok())
}

/// True when a rollback stopped only because the launcher or window visuals need a restart to finish; the boot
/// script itself was restored. The documented cycle restarts the unit and checks the inactive state again.
pub fn rollback_needs_restart(error: &str) -> bool {
    error.contains("OVC_ROLLBACK_VISUALS=reboot-required")
        && !error.contains("OVC_BOOT_RESTORE=unconfirmed")
}

/// Whether the head unit keeps the Controls activation across an in-place update to version `code`.
pub fn accepts_live_update(target: &Target<'_>, identity: &Identity, code: u64) -> bool {
    boot(target, identity, "status", None)
        .and_then(|status| BootStatus::parse(&status))
        .is_ok_and(|status| status.accepts_live_update(code))
}

pub fn require_inactive(
    target: &Target<'_>,
    identity: &Identity,
    require_block: bool,
) -> Result<()> {
    let status = boot(target, identity, "status", None).map_err(|error| {
        format!("An inactive setup must be verified before changing the Controls package or runtime. Use Device status or Roll back Controls. {error}")
    })?;
    let legacy = field(&status, "OVC_LEGACY_STATE")?;
    let rolled_back = field(&status, "OVC_RECOVERY_BLOCKED")? == "yes";
    if field(&status, "OVC_ROLLBACK_INERT")? != "yes"
        || !(legacy == "absent" || (legacy == "inert" && rolled_back))
        || (require_block && !rolled_back)
    {
        return Err("Controls has active or unverified device changes. Use Roll back Controls before changing the package or runtime.".into());
    }
    Ok(())
}

pub fn uninstall(target: &Target<'_>) -> Result<String> {
    let identity = Identity::read(target)?;
    require_inactive(target, &identity, true)?;
    identity.recheck(target)?;
    detach_buttons(target, &identity)?;
    require_success(&target.text(["uninstall", "-k", PACKAGE], 30)?)?;
    Ok("Controls was removed after checking device state. Android retained the app data.".into())
}

pub fn remove_for_migration(
    target: &Target<'_>,
    fingerprint: &str,
    export: &Path,
    storage: &Path,
) -> Result<String> {
    let identity = Identity::confirmed(target, fingerprint)?;
    require_inactive(target, &identity, true)?;
    let users = target.text(["shell", "pm", "list", "users"], 15)?;
    let owner_users: Vec<_> = users
        .lines()
        .filter_map(|line| {
            line.split_once("UserInfo{")?
                .1
                .split_once(':')
                .map(|(id, _)| id)
        })
        .collect();
    if owner_users != ["0"] {
        return Err("Signer migration requires a verified single Android owner profile. Preserve other users' data through system administration.".into());
    }
    let data = read_limited(export, MAX_SETTINGS_EXPORT)?;
    verify_settings_export(&data)?;
    let folder = new_folder(storage, "settings-migration")?;
    let preserved = folder.join("controls-settings.json");
    write_new(&preserved, &data)?;
    if read_limited(&preserved, MAX_SETTINGS_EXPORT)? != data {
        return Err("The PC copy of app settings could not be verified.".into());
    }
    let manifest = serde_json::json!({
        "fingerprint": &identity.fingerprint,
        "serial": &identity.serial,
        "sha256": format!("{:x}", Sha256::digest(&data)),
    });
    write_new(
        &folder.join("migration.json"),
        &serde_json::to_vec_pretty(&manifest).map_err(message)?,
    )?;
    identity.recheck(target)?;
    require_inactive(target, &identity, true)?;
    detach_buttons(target, &identity)?;
    target
        .text(["uninstall", PACKAGE], 30)
        .and_then(|result| require_success(&result))
        .map_err(|error| {
            format!(
                "Full removal was unconfirmed. The settings copy is in {}. {error}",
                folder.display()
            )
        })?;
    Ok(format!(
        "The old Controls APK and its data were removed. Install the signed release and import the settings copy from {}.",
        preserved.display()
    ))
}

fn verify_settings_export(data: &[u8]) -> Result<()> {
    let settings: Value = serde_json::from_slice(data)
        .map_err(|_| "Select a complete Controls settings export in JSON format.")?;
    let display = &settings["display"];
    // Mirror the stable export structure. The Android importer validates app-specific settings values.
    if settings["format"].as_str() != Some("org.openvoyah.controls.settings")
        || settings["schema"].as_u64() != Some(1)
        || !valid_button_settings(&settings["buttons"])
        || !valid_voice_settings(&settings["voice"])
        || !valid_localization_settings(&settings["localization"])
        || !matches!(settings["language"].as_str(), Some("en" | "ru" | "kk"))
        || !matches!(display["density"].as_i64(), Some(0 | 160 | 200 | 240 | 320))
        || display
            .get("clusterMedia")
            .is_some_and(|value| !value.is_boolean())
        || !valid_optional_settings(&settings)
    {
        return Err(
            "Select a complete Controls settings export from the selected head unit.".into(),
        );
    }
    Ok(())
}

fn valid_button_settings(buttons: &Value) -> bool {
    let Some(bindings) = buttons["bindings"].as_array() else {
        return false;
    };
    if buttons["schema"].as_u64() != Some(1)
        || !buttons["enabled"].is_boolean()
        || !matches!(buttons["holdMs"].as_u64(), Some(250..=2000))
        || !matches!(buttons["debounceMs"].as_u64(), Some(0..=500))
        || bindings.len() > 128
    {
        return false;
    }
    let mut ids = HashSet::new();
    let mut device_keys = HashSet::new();
    for binding in bindings {
        let (Some(id), Some(device), Some(code)) = (
            binding["id"].as_str(),
            binding["device"].as_str(),
            binding["keyCode"].as_u64(),
        ) else {
            return false;
        };
        if id.is_empty()
            || !(1..=65535).contains(&code)
            || matches!(code, 3 | 26)
            || device.contains('\0')
            || device.encode_utf16().count() > 256
            || !bounded_string(&binding["label"], 120)
            || !binding["enabled"].is_boolean()
            || !ids.insert(id)
            || !device_keys.insert((device, code))
            || !valid_button_action(&binding["short"])
            || !valid_button_action(&binding["long"])
        {
            return false;
        }
    }
    [
        (
            "panelActions",
            &[
                "navbar01",
                "navbar02",
                "navbar11",
                "navbar12",
                "navbar13",
                "navbar14",
                "navbar15",
                "mainHome",
                "mainApps",
                "passengerApps",
            ][..],
        ),
        (
            "steeringActions",
            &[
                "voiceShort",
                "voiceLong",
                "customShort",
                "customLong",
                "cameraShort",
                "cameraLong",
            ][..],
        ),
    ]
    .into_iter()
    .all(|(name, slots)| {
        buttons[name].as_object().is_none_or(|actions| {
            actions
                .iter()
                .all(|(slot, action)| slots.contains(&slot.as_str()) && valid_button_action(action))
        })
    })
}

fn valid_button_action(action: &Value) -> bool {
    let Some(component) = action["component"].as_str() else {
        return false;
    };
    if component.encode_utf16().count() > 512 || !bounded_string(&action["label"], 200) {
        return false;
    }
    match action["kind"].as_str() {
        Some("LAUNCH_APP") => component
            .split_once('/')
            .is_some_and(|(package, activity)| {
                [package, activity].into_iter().all(|part| {
                    !part.is_empty()
                        && part
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_.$".contains(&c))
                })
            }),
        Some("RUN_ROUTINE") => {
            let parts: Vec<_> = component.split('-').collect();
            parts.len() == 5
                && parts.iter().zip([8, 4, 4, 4, 12]).all(|(part, size)| {
                    part.len() == size
                        && part.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
                })
        }
        Some(
            "NONE" | "SYSTEM_SETTINGS" | "CONTROLS_SETTINGS" | "START_VOICE" | "CONTROLS_APPS",
        ) => true,
        _ => false,
    }
}

fn valid_voice_settings(voice: &Value) -> bool {
    voice["schema"].as_u64() == Some(1)
        && voice["values"].as_object().is_some_and(|values| {
            values.len() <= 528
                && values.values().all(|value| bounded_string(value, 1024))
                && values
                    .get("language")
                    .is_none_or(|value| matches!(value.as_str(), Some("en" | "ru" | "kk")))
        })
}

fn valid_localization_settings(localization: &Value) -> bool {
    let (Some(products), Some(packages)) = (
        localization["products"].as_array(),
        localization["packages"].as_object(),
    ) else {
        return false;
    };
    if localization["schema"].as_u64() != Some(1)
        || !localization["enabled"].is_boolean()
        || localization
            .get("preset")
            .is_some_and(|value| !matches!(value.as_str(), Some("en" | "ru" | "kk")))
        || products.len() > 20
        || !products.iter().all(|value| {
            value.as_str().is_some_and(|product| {
                (1..=80).contains(&product.len())
                    && product
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
            })
        })
    {
        return false;
    }
    let mut entries = 0;
    for (package, table) in packages {
        let Some(table) = table.as_object() else {
            return false;
        };
        entries += table.len();
        if entries > 1000
            || !matches!(
                package.as_str(),
                "com.qinggan.app.launcher"
                    | "com.qinggan.app.setting"
                    | "com.qinggan.app.vehicle"
                    | "com.qinggan.bluetoothphone"
                    | "com.qinggan.app.hiboard"
            )
            || !table.iter().all(|(key, value)| {
                !key.is_empty() && key.encode_utf16().count() <= 512 && bounded_string(value, 512)
            })
        {
            return false;
        }
    }
    true
}

fn valid_optional_settings(settings: &Value) -> bool {
    ["appWindows", "appPairs"]
        .into_iter()
        .all(|name| settings.get(name).is_none_or(Value::is_array))
        && [
            "passengerWorkspace",
            "appDisplayDpi",
            "appGrid",
            "desktopWallpapers",
            "desktopInfoCards",
            "desktopLayouts",
            "appearance",
            "displayPreview",
            "serviceReminder",
            "quickActions",
            "routines",
            "seatMemory",
            "headlightMonitoring",
            "vehicleAutomation",
            "playbackComfort",
            "adaptiveControlsBrightness",
            "seasonalClimate",
            "conditionalRules",
            "appIcons",
            "actionPermissions",
        ]
        .into_iter()
        .all(|name| settings.get(name).is_none_or(Value::is_object))
        && settings
            .get("updates")
            .is_none_or(|updates| updates["checkOnStartup"].is_boolean())
}

fn bounded_string(value: &Value, max_length: usize) -> bool {
    value
        .as_str()
        .is_some_and(|value| value.encode_utf16().count() <= max_length)
}

#[derive(Deserialize, Serialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
struct BootBackup {
    fingerprint: String,
    serial: String,
    context: String,
    owner: String,
    mode: String,
    sha256: String,
}

impl BootBackup {
    fn reported(output: &str) -> Result<Self> {
        Ok(Self {
            fingerprint: field(output, "OVC_BACKUP_FINGERPRINT")?.into(),
            serial: field(output, "OVC_BACKUP_SERIAL")?.into(),
            context: field(output, "OVC_BACKUP_CONTEXT")?.into(),
            owner: field(output, "OVC_BACKUP_OWNER")?.into(),
            mode: field(output, "OVC_BACKUP_MODE")?.into(),
            sha256: field(output, "OVC_BACKUP_SHA256")?.to_ascii_lowercase(),
        })
    }

    fn validate(&self, identity: &Identity, bytes: &[u8]) -> Result<()> {
        let owner_valid = self
            .owner
            .split_once(':')
            .is_some_and(|(uid, gid)| uid == "0" && gid.parse::<u32>().is_ok());
        let context_valid = self.context.len() <= 160
            && self
                .context
                .strip_prefix("u:object_r:")
                .is_some_and(|label| {
                    !label.is_empty()
                        && label
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_.:,".contains(&c))
                });
        if self.fingerprint != identity.fingerprint
            || self.serial != identity.serial
            || !context_valid
            || !owner_valid
            || !(3..=4).contains(&self.mode.len())
            || !self.mode.bytes().all(|c| (b'0'..=b'7').contains(&c))
            || !is_sha256(&self.sha256)
            || bytes.is_empty()
            || bytes.len() > MAX_BOOT
            || format!("{:x}", Sha256::digest(bytes)) != self.sha256
        {
            return Err(
                "The PC boot backup does not match this hardware, build, or verified original."
                    .into(),
            );
        }
        Ok(())
    }
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(message)?;
    file.write_all(bytes).map_err(message)?;
    file.sync_all().map_err(message)
}

pub fn export_boot_backup(
    target: &Target<'_>,
    fingerprint: &str,
    storage: &Path,
) -> Result<String> {
    let folder = export_boot_backup_folder(target, fingerprint, storage)?;
    Ok(format!(
        "Verified original boot script and recovery metadata saved to {}.",
        folder.display()
    ))
}

pub fn export_boot_backup_folder(
    target: &Target<'_>,
    fingerprint: &str,
    storage: &Path,
) -> Result<PathBuf> {
    let identity = Identity::confirmed(target, fingerprint)?;
    let output = boot(target, &identity, "backup", None)?;
    let remote = field(&output, "OVC_BACKUP_DIR")?;
    if !matches!(
        remote,
        "/data/adb/open-voyah-controls-boot" | "/data/local/tmp/open-voyah-controls-boot"
    ) {
        return Err("The head unit reported an unknown boot backup location.".into());
    }
    let backup = BootBackup::reported(&output)?;
    let path = format!("{remote}/original");
    let bytes = target.capture(&["exec-out", "cat", &path], 20, MAX_BOOT)?;
    backup.validate(&identity, &bytes)?;
    identity.recheck(target)?;
    let folder = new_folder(storage, "boot-backup")?;
    let original = folder.join("original");
    write_new(&original, &bytes)?;
    backup.validate(&identity, &fs::read(original).map_err(message)?)?;
    write_new(
        &folder.join("boot-backup.json"),
        &serde_json::to_vec_pretty(&backup).map_err(message)?,
    )?;
    Ok(folder)
}

pub fn install_access_boot(
    target: &Target<'_>,
    identity: &Identity,
    backup_folder: &Path,
    storage: &Path,
    trust: &Trust,
) -> Result<String> {
    let (backup, _) = load_pc_backup(backup_folder, identity)?;
    production::verify_preparation(target, identity, storage, trust)?;
    let result = boot(target, identity, "install-access", Some(&backup.sha256))?;
    identity.recheck(target)?;
    Ok(result)
}

fn read_limited(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(message)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(message)?;
    if bytes.len() > limit {
        return Err("A PC recovery file exceeds the expected size.".into());
    }
    Ok(bytes)
}

pub fn install_boot(
    target: &Target<'_>,
    fingerprint: &str,
    backup_folder: &Path,
    storage: &Path,
    trust: &Trust,
) -> Result<String> {
    let identity = Identity::confirmed(target, fingerprint)?;
    let (backup, _) = load_pc_backup(backup_folder, &identity)?;
    production::verify_activation(target, &identity, storage, trust)?;
    if backup != BootBackup::reported(&boot(target, &identity, "backup", None)?)? {
        return Err("The head unit's verified original or its attributes differ from the selected PC backup.".into());
    }
    let output = boot(target, &identity, "install", Some(&backup.sha256))?;
    identity.recheck(target)?;
    if field(&boot(target, &identity, "status", None)?, "OVC_BOOT_ENTRY")? != "present" {
        return Err("The head unit did not confirm the optional boot entry. Check Device status before retrying.".into());
    }
    Ok(output)
}

fn load_pc_backup(backup_folder: &Path, identity: &Identity) -> Result<(BootBackup, Vec<u8>)> {
    let backup: BootBackup = serde_json::from_slice(&read_limited(
        &backup_folder.join("boot-backup.json"),
        4096,
    )?)
    .map_err(message)?;
    let bytes = read_limited(&backup_folder.join("original"), MAX_BOOT)?;
    backup.validate(identity, &bytes)?;
    Ok((backup, bytes))
}

pub fn rollback(target: &Target<'_>, fingerprint: &str) -> Result<String> {
    let identity = Identity::confirmed(target, fingerprint)?;
    let result = boot(target, &identity, "rollback", None).map_err(recovery_error)?;
    confirm_rollback(target, &identity, result)
}

pub fn restore_exported(
    target: &Target<'_>,
    fingerprint: &str,
    backup_folder: &Path,
) -> Result<String> {
    let identity = Identity::confirmed(target, fingerprint)?;
    let (backup, original) = load_pc_backup(backup_folder, &identity)?;
    production::require_root(target)?;
    let encoded = STANDARD.encode(original);
    let mut script = String::from("ovc_external_original() {\nbase64 -d <<'OVC_ORIGINAL_BYTES'\n");
    for line in encoded.as_bytes().chunks(76) {
        script.push_str(std::str::from_utf8(line).expect("base64 is ASCII"));
        script.push('\n');
    }
    script.push_str("OVC_ORIGINAL_BYTES\n}\n");
    script.push_str(BOOT_TOOL);
    let result = target
        .script(
            &script,
            &[
                "restore-exported",
                &identity.fingerprint,
                &identity.serial,
                &backup.sha256,
                &backup.context,
                &backup.owner,
                &backup.mode,
            ],
            120,
        )
        .map_err(recovery_error)?;
    confirm_rollback(target, &identity, result)
}

fn recovery_error(error: String) -> String {
    if error.contains("OVC_ROLLBACK_VISUALS=reboot-required") {
        format!(
            "The unit requires a separate restart to finish recovery. Check Device status afterward before removing the APK. {error}"
        )
    } else {
        error
    }
}

fn confirm_rollback(target: &Target<'_>, identity: &Identity, result: String) -> Result<String> {
    identity.recheck(target)?;
    let status = boot(target, identity, "status", None)?;
    if field(&status, "OVC_ROLLBACK_INERT")? != "yes" {
        return Err(format!(
            "Rollback could not confirm a fully inactive setup. {result}"
        ));
    }
    Ok(format!(
        "Controls rollback verified. Removing the APK is a separate step.\r\n{result}"
    ))
}

pub fn rearm(
    target: &Target<'_>,
    fingerprint: &str,
    storage: &Path,
    trust: &Trust,
) -> Result<String> {
    let identity = Identity::confirmed(target, fingerprint)?;
    production::verify_activation(target, &identity, storage, trust)?;
    boot(target, &identity, "rearm", None)
}

const RUNTIME_GUARD: &str = r#"set -eu
export PATH=/system/bin:/system/xbin
[ "$(id -u)" = 0 ]
{ [ "$(getenforce)" = Enforcing ] || { [ "$(getenforce)" = Permissive ] && tr ' ' '
' < /proc/cmdline | grep -qx androidboot.selinux=permissive; }; }
[ "$(getprop ro.build.fingerprint)" = "$1" ]
[ "$(getprop ro.serialno)" = "$2" ]
[ "$(getprop ro.product.cpu.abi)" = arm64-v8a ]
[ -d /data/adb ] && [ ! -L /data/adb ] && [ "$(stat -c '%u:%g:%a' /data/adb)" = 0:0:700 ]
base=/data/adb/open-voyah-controls
"#;

#[derive(Deserialize, Eq, PartialEq)]
pub struct RuntimePin {
    pub version: String,
    pub file: String,
    pub binary_sha256: String,
    pub size: u64,
}

impl RuntimePin {
    pub fn portable() -> Result<Self> {
        Self::parse(RUNTIME.as_bytes())
    }

    pub fn from_apk(file: std::fs::File) -> Result<Self> {
        let mut apk = zip::ZipArchive::new(file).map_err(message)?;
        let entry = apk
            .by_name("assets/production/FRIDA_RUNTIME.json")
            .map_err(message)?;
        if !(1..=8192).contains(&entry.size()) {
            return Err("The APK injector manifest has an invalid size.".into());
        }
        let mut bytes = Vec::new();
        entry.take(8193).read_to_end(&mut bytes).map_err(message)?;
        Self::parse(&bytes)
    }

    fn parse(bytes: &[u8]) -> Result<Self> {
        let runtime: Self = serde_json::from_slice(bytes).map_err(message)?;
        if bytes.len() > 8192
            || runtime.file != format!("open-voyah-controls-frida-{}", runtime.version)
            || !safe_id(&runtime.version, 20)
            || runtime.version.contains(['/', ':'])
            || !is_sha256(&runtime.binary_sha256)
            || !(1..=crate::kit::MAX_RUNTIME_BYTES).contains(&runtime.size)
        {
            return Err("The pinned injector manifest is invalid.".into());
        }
        Ok(runtime)
    }

    pub fn staged_on(&self, target: &Target<'_>, identity: &Identity) -> Result<bool> {
        let existing = target.script(&format!("{RUNTIME_GUARD}\nif [ -f \"$base/$3\" ] && [ ! -L \"$base/$3\" ] && [ \"$(stat -c %u:%a:%h \"$base/$3\")\" = 0:500:1 ] && [ \"$(sha256sum \"$base/$3\" | awk '{{print $1}}')\" = \"$4\" ]; then echo OVC_RUNTIME_PRESENT; else echo OVC_RUNTIME_MISSING; fi\n"),
            &[&identity.fingerprint, &identity.serial, &self.file, &self.binary_sha256], 30)?;
        match existing.as_str() {
            "OVC_RUNTIME_PRESENT" => {
                identity.recheck(target)?;
                Ok(true)
            }
            "OVC_RUNTIME_MISSING" => Ok(false),
            _ => Err("The runtime state could not be verified.".into()),
        }
    }
}

pub fn install_runtime(
    target: &Target<'_>,
    source: &Path,
    storage: &Path,
    trust: &Trust,
    progress: impl Fn(String),
) -> Result<String> {
    stage_runtime(
        target,
        source,
        storage,
        trust,
        &RuntimePin::portable()?,
        true,
        progress,
    )
}

pub fn stage_setup_runtime(
    target: &Target<'_>,
    source: &Path,
    storage: &Path,
    trust: &Trust,
    runtime: &RuntimePin,
    progress: impl Fn(String),
) -> Result<String> {
    stage_runtime(target, source, storage, trust, runtime, false, progress)
}

fn stage_runtime(
    target: &Target<'_>,
    source: &Path,
    storage: &Path,
    trust: &Trust,
    runtime: &RuntimePin,
    reviewed: bool,
    progress: impl Fn(String),
) -> Result<String> {
    let staged = ScratchFile::copy_from(storage, source, target)?;
    let _locked = staged.lock()?;
    if digest(&staged.path, target.stop)? != runtime.binary_sha256 {
        return Err("The injector does not match the project's pinned SHA-256.".into());
    }
    let identity = Identity::read(target)?;
    progress("Checking the reviewed firmware and installed Controls release…".into());
    if reviewed {
        production::verify_activation(target, &identity, storage, trust)?;
    } else {
        production::verify_preparation(target, &identity, storage, trust)?;
    }
    if runtime.staged_on(target, &identity)? {
        return Ok(format!(
            "Verified injector {} is already staged.",
            runtime.version
        ));
    }
    require_inactive(target, &identity, false)?;
    let prepare = format!(
        "{RUNTIME_GUARD}{}",
        r#"umask 077
if [ ! -e "$base" ]; then mkdir -m 700 "$base"; fi
[ -d "$base" ] && [ ! -L "$base" ] && [ "$(stat -c '%u:%g:%a' "$base")" = 0:0:700 ]
[ ! -f "$base/enabled" ]
[ ! -e "$base/$3" ] || { [ -f "$base/recovery.blocked" ] && [ ! -L "$base/recovery.blocked" ]; }
now=$(date +%s)
case "$now" in ''|*[!0-9]*) exit 2 ;; esac
for stale in "$base"/.injector.????????; do
  [ -f "$stale" ] && [ ! -L "$stale" ] && [ "$(stat -c '%u:%g:%h' "$stale")" = 0:0:1 ] || continue
  modified=$(stat -c %Y "$stale")
  case "$modified" in ''|*[!0-9]*) continue ;; esac
  if [ "$((now - modified))" -gt 600 ]; then rm -f -- "$stale"; fi
done
mktemp "$base/.injector.XXXXXXXX"
"#
    );
    let incoming = target.script(
        &prepare,
        &[&identity.fingerprint, &identity.serial, &runtime.file],
        20,
    )?;
    if !incoming
        .strip_prefix("/data/adb/open-voyah-controls/.injector.")
        .is_some_and(|name| name.len() == 8 && name.bytes().all(|c| c.is_ascii_alphanumeric()))
    {
        return Err("The head unit returned an invalid injector staging location.".into());
    }
    target.text(
        [
            OsStr::new("push"),
            staged.path.as_os_str(),
            OsStr::new(&incoming),
        ],
        120,
    )?;
    let finalize = format!(
        "{RUNTIME_GUARD}{}",
        r#"[ -d "$base" ] && [ ! -L "$base" ] && [ "$(stat -c '%u:%g:%a' "$base")" = 0:0:700 ]
case "$3" in "$base"/.injector.*) ;; *) exit 2 ;; esac
[ -f "$3" ] && [ ! -L "$3" ] && [ "$(stat -c '%u:%g:%h' "$3")" = 0:0:1 ]
trap 'rm -f -- "$3"' EXIT
[ ! -f "$base/enabled" ]
[ ! -e "$base/$6" ] || { [ -f "$base/recovery.blocked" ] && [ ! -L "$base/recovery.blocked" ]; }
[ "$(sha256sum "$3" | awk '{print $1}')" = "$4" ]
chmod 500 "$3"
[ "$("$3" --version)" = "$5" ]
[ ! -L "$base/$6" ] && { [ ! -e "$base/$6" ] || [ -f "$base/$6" ]; }
mv -f -- "$3" "$base/$6"
sync
[ "$(stat -c '%u:%g:%a' "$base/$6")" = 0:0:500 ]
[ "$(sha256sum "$base/$6" | awk '{print $1}')" = "$4" ]
printf 'OVC_RUNTIME_STAGED\n'
"#
    );
    let result = target.script(
        &finalize,
        &[
            &identity.fingerprint,
            &identity.serial,
            &incoming,
            &runtime.binary_sha256,
            &runtime.version,
            &runtime.file,
        ],
        35,
    )?;
    if result != "OVC_RUNTIME_STAGED" {
        return Err("The head unit did not confirm the verified injector.".into());
    }
    Ok(format!(
        "Verified injector {} staged. Open Controls and connect Frida as a separate step.",
        runtime.version
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn settings_export(language: &str) -> Value {
        json!({
            "format": "org.openvoyah.controls.settings",
            "schema": 1,
            "buttons": { "schema": 1, "enabled": true, "holdMs": 650, "debounceMs": 100, "bindings": [] },
            "voice": { "schema": 1, "values": {} },
            "localization": { "schema": 1, "enabled": false, "products": [], "packages": {} },
            "language": language,
            "display": { "density": 0 }
        })
    }

    #[test]
    fn settings_export_accepts_supported_languages_with_or_without_retired_switch() {
        for language in ["en", "ru", "kk"] {
            let mut settings = settings_export(language);
            for density in [0, 160, 200, 240, 320] {
                settings["display"] = json!({ "density": density });
                verify_settings_export(&serde_json::to_vec(&settings).unwrap()).unwrap();
                for enabled in [false, true] {
                    settings["display"]["clusterMedia"] = json!(enabled);
                    verify_settings_export(&serde_json::to_vec(&settings).unwrap()).unwrap();
                }
            }
        }
    }

    #[test]
    fn settings_export_rejects_incomplete_or_invalid_archives() {
        let mut settings = settings_export("kk");
        for value in [Value::Null, json!("false"), json!(0)] {
            settings["display"]["clusterMedia"] = value;
            assert!(verify_settings_export(&serde_json::to_vec(&settings).unwrap()).is_err());
        }
        for (field, value) in [
            ("/format", json!("other")),
            ("/schema", json!(2)),
            ("/buttons", json!({"schema": 1, "bindings": []})),
            ("/buttons/schema", json!(2)),
            ("/buttons/bindings", json!({})),
            ("/buttons/bindings", json!([{}])),
            ("/buttons/holdMs", json!(249)),
            ("/buttons/debounceMs", json!(501)),
            ("/voice", json!({})),
            ("/voice", Value::Null),
            ("/voice/schema", json!(2)),
            ("/voice/values", json!([])),
            ("/voice/values", json!({"engine": {}})),
            ("/voice/values", json!({"language": "fr"})),
            ("/localization", json!({})),
            ("/localization", json!([])),
            ("/localization/schema", json!(2)),
            ("/localization/enabled", json!("false")),
            ("/localization/products", json!(["../wrong"])),
            (
                "/localization/packages",
                json!({"com.qinggan.app.launcher": {"Name": false}}),
            ),
            ("/localization/packages", json!({"other": {}})),
            ("/language", json!("fr")),
            ("/display/density", json!(161)),
            ("/display/density", json!(160.0)),
            ("/display/density", json!("160")),
        ] {
            let mut invalid = settings_export("kk");
            *invalid.pointer_mut(field).unwrap() = value;
            assert!(
                verify_settings_export(&serde_json::to_vec(&invalid).unwrap()).is_err(),
                "{field}"
            );
        }
        assert!(
            verify_settings_export(&serde_json::to_vec(&settings["buttons"]).unwrap()).is_err()
        );
        assert!(verify_settings_export(b"{").is_err());
    }

    #[test]
    fn settings_export_checks_bindings_and_preserves_optional_sections() {
        let mut settings = settings_export("kk");
        let binding = json!({
            "id": "fixture", "label": "Руль", "device": "wheel", "keyCode": 84, "enabled": true,
            "short": { "kind": "LAUNCH_APP", "component": "com.example/.Main", "label": "Maps" },
            "long": { "kind": "RUN_ROUTINE", "component": "44444444-2222-2222-2222-444444444444", "label": "Warm up" }
        });
        settings["buttons"]["bindings"] = json!([binding]);
        settings["voice"]["values"] = json!({ "language": "kk", "duckMedia": "true" });
        settings["localization"]["preset"] = json!("kk");
        settings["localization"]["packages"] =
            json!({"com.qinggan.app.launcher": {"Name": "Атау"}});
        settings["updates"] = json!({"checkOnStartup": false});
        settings["appPairs"] = json!([]);
        settings["futureSection"] = json!({"new": true});
        verify_settings_export(&serde_json::to_vec(&settings).unwrap()).unwrap();

        for (field, value) in [
            ("/buttons/bindings", json!([binding, binding])),
            ("/buttons/bindings/0/keyCode", json!(26)),
            (
                "/buttons/bindings/0/short/component",
                json!("package/invalid/path"),
            ),
            (
                "/buttons/bindings/0/long/component",
                json!("invalid-routine"),
            ),
            ("/localization/preset", json!("fr")),
            ("/updates", json!({})),
            ("/appPairs", json!({})),
        ] {
            let mut invalid = settings.clone();
            *invalid.pointer_mut(field).unwrap() = value;
            assert!(
                verify_settings_export(&serde_json::to_vec(&invalid).unwrap()).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn settings_export_reads_the_android_size_limit_in_bytes() {
        let folder = new_folder(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("target"),
            "settings-export-fixture",
        )
        .unwrap();
        let export = folder.join("settings.json");
        let mut data = serde_json::to_vec(&settings_export("kk")).unwrap();
        data.resize(3 * 1024 * 1024, b' ');
        fs::write(&export, &data).unwrap();
        let original = read_limited(&export, MAX_SETTINGS_EXPORT).unwrap();
        assert_eq!(original, data);
        verify_settings_export(&original).unwrap();

        data.push(b' ');
        fs::write(&export, data).unwrap();
        assert_eq!(
            read_limited(&export, MAX_SETTINGS_EXPORT).unwrap_err(),
            "A PC recovery file exceeds the expected size."
        );
        fs::remove_file(export).unwrap();
        fs::remove_dir(folder).unwrap();
    }
}
