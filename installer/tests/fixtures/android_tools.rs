use std::{fs, io::Read, path::Path};

const ORIGINAL: &[u8] = b"#!/system/bin/sh\necho stock\n";
const BOOT_SHA: &str = "c4da4be759d9d08f1962899015f2d05b13e18c6515ae99b9a5f108691607ef30";

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut command: Vec<&str> = args[1..].iter().map(String::as_str).collect();
    let executable = Path::new(&args[0]);
    let state = executable.parent().unwrap();
    let installed = state.join("installed-apk");
    let active = state.join("active-hooks");
    let blocked = state.join("recovery-blocked");
    let legacy = state.join("legacy-files");
    let foreign = state.join("foreign-transport");
    let youtube = state.join("installed-youtube");
    if executable.file_stem().and_then(|s| s.to_str()) == Some("aapt2") {
        if let ["dump", "badging", apk] = command.as_slice() {
            let bytes = fs::read_to_string(apk).unwrap();
            let package = if bytes == "wrong" {
                "com.example.wrong"
            } else if let Some(name) = bytes.strip_prefix("app-") {
                // Other apps: "app-<name>" is package com.example.<name>.
                println!("package: name='com.example.{name}' versionCode='7' versionName='1.{}'\nsdkVersion:'26'", name.len());
                return;
            } else if bytes.starts_with("youtube") {
                "org.openvoyah.youtube"
            } else {
                "org.openvoyah.controls"
            };
            let (code, version) = match bytes.as_str() {
                "newer" => (16, "0.13.0"),
                "update" => (15, "0.12.1"),
                "youtube-newer" => (5, "0.3.0"),
                "youtube-update" => (4, "0.2.0"),
                "youtube" | "youtube-controls-key" | "youtube-debug" => (3, "0.1.0"),
                "owner-debug" => (30, "0.21.0-local"),
                _ => (14, "0.12.0"),
            };
            println!("package: name='{package}' versionCode='{code}' versionName='{version}'\nsdkVersion:'28'");
            if bytes == "youtube-debug" || bytes == "owner-debug" {
                println!("application-debuggable");
            }
            if bytes == "x86-only" {
                println!("native-code: 'x86_64'");
            } else if bytes == "arm-secondary" {
                println!("native-code: 'armeabi-v7a'");
            }
            return;
        }
    }
    if executable.file_stem().and_then(|s| s.to_str()) == Some("java")
        && command.first() == Some(&"-jar")
    {
        let bytes = fs::read_to_string(command.last().unwrap()).unwrap();
        // The YouTube app has its own release key; one built with the Controls key must be refused.
        let cert = if bytes == "wrong-signer" {
            "2"
        } else if bytes == "owner-debug" {
            "4"
        } else if bytes.starts_with("youtube") && bytes != "youtube-controls-key" {
            "3"
        } else {
            "1"
        }
        .repeat(64);
        println!("Signer #1 certificate SHA-256 digest: {cert}");
        return;
    }
    let transport = fs::read_to_string(state.join("transport")).unwrap_or("7".into());
    if command.first() == Some(&"-t") {
        if command.get(1) != Some(&transport.as_str()) {
            eprintln!("The selected transport is no longer connected.");
            std::process::exit(1);
        }
        // Share the command handlers while rejecting every stale transport above.
        command[1] = "7";
    }
    if let ["-t", "7", "shell", "-T", "sh", "-s", "--", tail @ ..] = command.as_slice() {
        let mut script = String::new();
        std::io::stdin().read_to_string(&mut script).unwrap();
        match tail {
            ["example/demo/build", "hardware-a"] if script.contains("OVC_BUTTONS_DETACHED") => {
                assert!(!active.exists() && !legacy.exists());
                fs::write(state.join("buttons-detached"), "confirmed").unwrap();
                println!("OVC_BUTTONS_DETACHED");
                return;
            }
            [] if script.contains("OVC_SELINUX_READY") => {
                println!("OVC_SELINUX_READY");
                return;
            }
            [] if script.contains("pm list packages -3") => {
                if let Ok(entries) = fs::read_dir(state.join("installed-apps")) {
                    let mut names: Vec<_> = entries.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
                    names.sort();
                    for name in names {
                        println!("{name}\t1.0");
                    }
                }
                return;
            }
            [] if script.contains("recovery.blocked") && script.contains("echo unknown") => {
                println!("{}", if blocked.exists() { "blocked" } else { "clear" });
                return;
            }
            [] if script.contains("ro.build.version.sdk") => {
                let serial = if state.join("changed-identity").exists() { "hardware-b" } else { "hardware-a" };
                println!("ro.build.fingerprint=example/demo/build\nro.serialno={serial}\nro.product.name=f0506h\nro.product.cpu.abi=arm64-v8a\nro.build.version.sdk=30");
                return;
            }
            [nonce] if script.contains("/app-probe") => {
                assert_eq!(fs::read_to_string(state.join("setup-nonce")).unwrap(), *nonce);
                let result = fs::read_to_string(state.join("setup-result")).unwrap_or("unreviewed\tfirmware\t1\t1".into());
                println!("{nonce}\t{result}"); return;
            }
            ["org.openvoyah.youtube"] if script.contains("pm path --user 0") => {
                if youtube.exists() {
                    println!("package:/data/app/youtube/base.apk");
                } else {
                    println!("OVC_PACKAGE_ABSENT");
                }
                return;
            }
            ["org.openvoyah.youtube"] if script.contains("dumpsys package") => {
                match fs::read_to_string(&youtube).as_deref() {
                    Ok("youtube-newer") => println!("0.3.0"),
                    Ok("youtube-update") => println!("0.2.0"),
                    Ok(_) => println!("0.1.0"),
                    Err(_) => println!("OVC_PACKAGE_ABSENT"),
                }
                return;
            }
            ["org.openvoyah.controls"] if script.contains("pm path --user 0") => {
                if installed.exists() {
                    println!("package:/data/app/controls/base.apk");
                } else {
                    println!("OVC_PACKAGE_ABSENT");
                }
                return;
            }
            [mode, "example/demo/build", "hardware-a", extra @ ..]
                if script.contains("OVC_ROLLBACK_INERT") =>
            {
                match (*mode, extra) {
                    ("status", []) => {
                        let inert = if active.exists() || legacy.exists() { "no" } else { "yes" };
                        let prior = if legacy.exists() { "active" } else { "absent" };
                        let recovery = if blocked.exists() { "yes" } else { "no" };
                        let (entry, ready) = if active.exists() { ("present", "launcher,window") } else { ("absent", "") };
                        println!("OVC_ROLLBACK_INERT={inert}\nOVC_LEGACY_STATE={prior}\nOVC_RECOVERY_BLOCKED={recovery}\nOVC_BOOT_ENTRY={entry}\nOVC_READY_CHANNELS={ready}");
                    }
                    ("backup", []) => {
                        println!("OVC_BACKUP_DIR=/data/adb/open-voyah-controls-boot\nOVC_BACKUP_SHA256={BOOT_SHA}\nOVC_BACKUP_FINGERPRINT=example/demo/build\nOVC_BACKUP_SERIAL=hardware-a\nOVC_BACKUP_CONTEXT=u:object_r:system_file:s0:c1,c2\nOVC_BACKUP_OWNER=0:0\nOVC_BACKUP_MODE=755");
                    }
                    ("rollback", [])
                    | ("restore-exported", [BOOT_SHA, "u:object_r:system_file:s0:c1,c2", "0:0", "755"]) => {
                        if *mode == "restore-exported" {
                            assert!(script.starts_with("ovc_external_original() {"));
                            assert!(script.contains("IyEvc3lzdGVtL2Jpbi9zaAplY2hvIHN0b2NrCg=="));
                        }
                        let _ = fs::remove_file(&active);
                        let _ = fs::remove_file(&legacy);
                        fs::write(&blocked, b"yes").unwrap();
                        println!("OVC_ROLLBACK_INERT=yes");
                    }
                    _ => panic!("Unexpected mock boot action"),
                }
                return;
            }
            _ => {}
        }
    }
    match command.as_slice() {
        ["devices", "-l"] => {
            if state.join("devices-unavailable").exists() {
                eprintln!("Fixture device enumeration failed.");
                std::process::exit(1);
            }
            println!("List of devices attached\nunit-a device model:Demo transport_id:{transport}\nunit-b unauthorized transport_id:8");
        }
        ["-t", "7", "get-serialno"] => println!("{}", if foreign.exists() { "different-unit" } else { "unit-a" }),
        // The YouTube app installs beside an active Controls setup; it must not need a rollback.
        ["-t", "7", "install", "-r", "--user", "0", path]
            if path.ends_with(".apk") && fs::read_to_string(path).unwrap().starts_with("youtube") =>
        {
            if state.join("youtube-incompatible").exists() {
                println!("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]");
                return;
            }
            fs::copy(path, &youtube).unwrap();
            println!("Success");
        }
        ["-t", "7", "pull", "/data/app/youtube/base.apk", destination] => {
            fs::copy(&youtube, destination).unwrap();
        }
        ["-t", "7", "install", "-r", "--user", "0", path]
            if path.ends_with(".apk") && fs::read_to_string(path).unwrap().starts_with("app-") =>
        {
            let name = fs::read_to_string(path).unwrap();
            let apps = state.join("installed-apps");
            fs::create_dir_all(&apps).unwrap();
            fs::write(apps.join(format!("com.example.{}", &name[4..])), &name).unwrap();
            println!("Success");
        }
        ["-t", "7", "shell", "pm", "uninstall", "--user", "0", package] => {
            match fs::remove_file(state.join("installed-apps").join(package)) {
                Ok(()) => println!("Success"),
                Err(_) => println!("Failure [DELETE_FAILED_INTERNAL_ERROR]"),
            }
        }
        ["-t", "7", "install", "-r", "--user", "0", path] if path.ends_with(".apk") => {
            assert!(!active.exists() && !legacy.exists());
            fs::copy(path, &installed).unwrap();
            println!("Success");
        }
        ["-t", "7", "pull", "/data/app/controls/base.apk", destination] => {
            fs::copy(&installed, destination).unwrap();
        }
        ["-t", "7", "uninstall", "-k", "org.openvoyah.controls"] => {
            assert!(!active.exists() && !legacy.exists());
            assert!(state.join("buttons-detached").exists());
            fs::remove_file(state.join("buttons-detached")).unwrap();
            fs::remove_file(&installed).unwrap();
            println!("Success");
        }
        ["-t", "7", "uninstall", "org.openvoyah.controls"] => {
            assert!(blocked.exists() && !active.exists() && !legacy.exists());
            assert!(state.join("buttons-detached").exists());
            fs::remove_file(state.join("buttons-detached")).unwrap();
            fs::remove_file(&installed).unwrap();
            fs::write(state.join("full-remove"), "confirmed").unwrap();
            println!("Success");
        }
        ["-t", "7", "shell", "pm", "list", "users"] => println!("Users:\n    UserInfo{{0:Owner:13}} running"),
        ["-t", "7", "shell", "am", "get-current-user"] => println!("0"),
        ["-t", "7", "shell", "id", "-u"] => println!("{}", if state.join("no-root").exists() { "2000" } else { "0" }),
        ["-t", "7", "root"] => {
            if state.join("root-denied").exists() { println!("adbd cannot run as root in production builds"); }
            else {
                let _ = fs::remove_file(state.join("no-root"));
                if state.join("change-transport-after-root").exists() {
                    fs::write(state.join("transport"), "9").unwrap();
                }
                if state.join("swap-after-root").exists() { fs::write(state.join("changed-identity"), b"yes").unwrap(); }
                println!("restarting adbd as root");
            }
        }
        ["-t", "7", "shell", "getenforce"] => println!("Enforcing"),
        ["-t", "7", "shell", "cat", "/proc/sys/kernel/random/uuid"] => println!("abababab-abab-abab-abab-abababababab"),
        ["-t", "7", "shell", "am", "start", "--user", "0", "-n", "org.openvoyah.controls/.SetupActivity", "--es", "request", nonce] => {
            fs::write(state.join("setup-nonce"), nonce).unwrap(); println!("Starting: Intent");
        }
        ["-t", "7", "exec-out", "cat", "/data/adb/open-voyah-controls-boot/original"] => {
            use std::io::Write;
            std::io::stdout().write_all(ORIGINAL).unwrap();
        }
        ["-t", "7", "shell", "am", "start", "-n", "org.openvoyah.controls/.MainActivity"] => {
            println!("Starting: Intent");
        }
        ["-t", "7", "shell", "getprop", "ro.product.name"] => println!("f0506h"),
        ["-t", "7", "shell", "getprop", "ro.product.cpu.abilist"] => {
            let abis = fs::read_to_string(state.join("supported-abis"))
                .unwrap_or_else(|_| "arm64-v8a,armeabi-v7a".into());
            println!("{abis}");
        }
        ["-t", "7", "shell", "getprop", "ro.build.fingerprint"] => println!("example/demo/build"),
        _ => {
            eprintln!("Unexpected mock Android command: {command:?}");
            std::process::exit(2);
        }
    }
}
