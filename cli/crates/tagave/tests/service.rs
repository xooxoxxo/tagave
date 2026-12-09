//! The service files, and what is run for them. Nothing here reaches launchd
//! or systemd: the runner only writes down.

use std::path::Path;

use tagave::service::{Manager, install, plist, remove, unit};

#[test]
fn the_files() {
    let exe = Path::new("/opt/R&D \"x\" 100%/$tagave");
    assert_eq!(
        plist(Path::new("/opt/R&D/tagave")),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>dev.tagave.daemon</string>
	<key>ProgramArguments</key>
	<array>
		<string>/opt/R&amp;D/tagave</string>
		<string>daemon</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ProcessType</key>
	<string>Interactive</string>
</dict>
</plist>
"#
    );
    assert_eq!(
        unit(exe),
        r#"[Unit]
Description=tagave player

[Service]
ExecStart="/opt/R&D \"x\" 100%%/$tagave" daemon
Restart=on-failure
RestartPreventExitStatus=3
SuccessExitStatus=3

[Install]
WantedBy=default.target
"#
    );
}

#[test]
fn installed_and_removed() {
    let home = tempfile::tempdir().unwrap();
    for (manager, file, on, off) in [
        (
            Manager::Launchd { uid: 501 },
            "Library/LaunchAgents/dev.tagave.daemon.plist",
            &["launchctl bootstrap gui/501 FILE"][..],
            &["launchctl bootout gui/501/dev.tagave.daemon"][..],
        ),
        (
            Manager::Systemd { config: None },
            ".config/systemd/user/tagave.service",
            &[
                "systemctl --user daemon-reload",
                "systemctl --user enable --now tagave.service",
            ],
            &[
                "systemctl --user disable --now tagave.service",
                "systemctl --user daemon-reload",
            ],
        ),
    ] {
        let file = home.path().join(file);
        let mut ran = Vec::new();
        let mut run = |words: &[&str]| {
            ran.push(words.join(" ").replace(file.to_str().unwrap(), "FILE"));
            Ok(())
        };
        install(&manager, home.path(), Path::new("/bin/tagave"), &mut run).unwrap();
        assert!(file.exists());
        remove(&manager, home.path(), &mut run).unwrap();
        assert!(!file.exists());
        // not there: nothing to run
        remove(&manager, home.path(), &mut run).unwrap();
        assert_eq!(ran, [on, off].concat());
    }
}

#[test]
fn a_failed_install_leaves_nothing() {
    let home = tempfile::tempdir().unwrap();
    let mut ran = Vec::new();
    let mut run = |words: &[&str]| {
        ran.push(words[2..].join(" "));
        Err("no bus".to_string())
    };
    let exe = Path::new("/bin/tagave");
    let failed = install(
        &Manager::Systemd { config: None },
        home.path(),
        exe,
        &mut run,
    );
    assert_eq!(failed, Err("no bus".into()));
    let file = home.path().join(".config/systemd/user/tagave.service");
    assert!(!file.exists());
    let off = "disable --now tagave.service";
    let active = "is-active --quiet tagave.service";
    assert_eq!(ran, ["daemon-reload", off, active, "daemon-reload"]);
}

#[test]
fn a_failed_reinstall_keeps_the_old_service() {
    let home = tempfile::tempdir().unwrap();
    for (manager, file, load) in [
        (
            Manager::Launchd { uid: 501 },
            "Library/LaunchAgents/dev.tagave.daemon.plist",
            "bootstrap",
        ),
        (
            Manager::Systemd { config: None },
            ".config/systemd/user/tagave.service",
            "enable",
        ),
    ] {
        let file = home.path().join(file);
        let mut loaded = 0;
        // the new one does not load
        let mut run = |words: &[&str]| {
            if !words.contains(&load) {
                return Ok(());
            }
            if std::fs::read_to_string(&file).unwrap().contains("/new/") {
                return Err("no".to_string());
            }
            loaded += 1;
            Ok(())
        };
        let mut put = |exe: &str| install(&manager, home.path(), Path::new(exe), &mut run);
        put("/old/tagave").unwrap();
        assert_eq!(put("/new/tagave"), Err("no".into()));
        assert!(std::fs::read_to_string(&file).unwrap().contains("/old/"));
        assert_eq!(loaded, 2);
    }
}

/// systemd looks in `$XDG_CONFIG_HOME/systemd/user`.
#[test]
fn the_unit_goes_where_systemd_looks() {
    let home = tempfile::tempdir().unwrap();
    let config = home.path().join("elsewhere");
    let manager = Manager::Systemd {
        config: Some(config.clone()),
    };
    let mut run = |_: &[&str]| Ok(());
    install(&manager, home.path(), Path::new("/bin/tagave"), &mut run).unwrap();
    let file = config.join("systemd/user/tagave.service");
    assert!(file.exists());
    assert!(!home.path().join(".config").exists());
    remove(&manager, home.path(), &mut run).unwrap();
    assert!(!file.exists());
}

/// A service that is still loaded keeps its file, so removal can be tried
/// again; one that was not loaded is removed.
#[test]
fn a_service_that_does_not_stop_is_kept() {
    let home = tempfile::tempdir().unwrap();
    for (manager, file, stop, check) in [
        (
            Manager::Launchd { uid: 501 },
            "Library/LaunchAgents/dev.tagave.daemon.plist",
            "bootout",
            "print",
        ),
        (
            Manager::Systemd { config: None },
            ".config/systemd/user/tagave.service",
            "disable",
            "is-active",
        ),
    ] {
        let file = home.path().join(file);
        let exe = Path::new("/bin/tagave");
        install(&manager, home.path(), exe, &mut |_: &[&str]| Ok(())).unwrap();
        // it does not stop, and is still there
        let mut stuck = |words: &[&str]| match words.contains(&stop) {
            true => Err("denied".to_string()),
            false => Ok(()),
        };
        assert_eq!(
            remove(&manager, home.path(), &mut stuck),
            Err("denied".into())
        );
        assert!(file.exists(), "{check}");
        // it was not loaded at all
        let mut gone = |words: &[&str]| match words.contains(&stop) || words.contains(&check) {
            true => Err("not loaded".to_string()),
            false => Ok(()),
        };
        remove(&manager, home.path(), &mut gone).unwrap();
        assert!(!file.exists(), "{check}");
    }
}
