//! The service files, and what is run for them. Nothing here reaches launchd
//! or systemd: the runner only writes down.

use std::path::Path;

use tagave::service::{Manager, install, manager_config, plist, remove, unit};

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
            Manager::Systemd {
                config: None,
                shell: None,
            },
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
        &Manager::Systemd {
            config: None,
            shell: None,
        },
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
            Manager::Systemd {
                config: None,
                shell: None,
            },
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
        shell: None,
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
            Manager::Systemd {
                config: None,
                shell: None,
            },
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

/// The folder the user manager looks in, from `systemctl --user
/// show-environment`; a relative one or none is `~/.config`.
#[test]
fn the_manager_s_config_folder() {
    let shown = "HOME=/home/ada\nXDG_CONFIG_HOME=/home/ada/etc\nPATH=/bin\n";
    assert_eq!(manager_config(shown), Some("/home/ada/etc".into()));
    assert_eq!(manager_config("XDG_CONFIG_HOME=etc\n"), None);
    assert_eq!(manager_config("HOME=/home/ada\n"), None);
}

/// An earlier install where this shell's `XDG_CONFIG_HOME`, or `~/.config`,
/// put it is removed too.
#[test]
fn an_install_in_another_config_folder_is_removed() {
    let home = tempfile::tempdir().unwrap();
    let manager = Manager::Systemd {
        config: Some(home.path().join("managed")),
        shell: Some(home.path().join("shell")),
    };
    let old = [
        home.path().join("shell/systemd/user/tagave.service"),
        home.path().join(".config/systemd/user/tagave.service"),
    ];
    for file in &old {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "old").unwrap();
    }
    let mut ran = Vec::new();
    let mut run = |words: &[&str]| {
        ran.push(words[2..].join(" "));
        Ok(())
    };
    remove(&manager, home.path(), &mut run).unwrap();
    assert!(old.iter().all(|file| !file.exists()));
    assert_eq!(ran, ["disable --now tagave.service", "daemon-reload"]);
}

/// systemd quotes a value with spaces or special characters, the way a
/// shell reads it back; it is decoded, not run.
#[test]
fn a_quoted_config_folder_is_decoded() {
    let shown = "XDG_CONFIG_HOME=$'/home/ada/my config\\'s \\\\x\\tz'\n";
    assert_eq!(
        manager_config(shown),
        Some("/home/ada/my config's \\x\tz".into())
    );
    let shown = "XDG_CONFIG_HOME=\"/home/ada/a b \\\"q\\\" \\$x\"\n";
    assert_eq!(manager_config(shown), Some("/home/ada/a b \"q\" $x".into()));
    assert_eq!(
        manager_config("XDG_CONFIG_HOME=$'/h/\\xc3\\xa9'\n"),
        Some("/h/\u{e9}".into())
    );
    // not something systemd writes: no guess
    assert_eq!(manager_config("XDG_CONFIG_HOME=$'/h/\\q'\n"), None);
    assert_eq!(manager_config("XDG_CONFIG_HOME=$'/h/unended\n"), None);
}

/// A unit that was installed runs the new program at once: reinstalling
/// restarts it (and starts it if it was stopped).
#[test]
fn a_reinstall_restarts_the_unit() {
    let home = tempfile::tempdir().unwrap();
    let manager = Manager::Systemd {
        config: None,
        shell: None,
    };
    let mut ran = Vec::new();
    let mut run = |words: &[&str]| {
        ran.push(words[2..].join(" "));
        Ok(())
    };
    install(&manager, home.path(), Path::new("/old/tagave"), &mut run).unwrap();
    install(&manager, home.path(), Path::new("/new/tagave"), &mut run).unwrap();
    assert_eq!(
        ran,
        [
            "daemon-reload",
            "enable --now tagave.service",
            "daemon-reload",
            "enable tagave.service",
            "restart tagave.service",
        ]
    );
}
