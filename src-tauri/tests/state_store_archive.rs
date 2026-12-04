use rls_lib::state_store::{StateUpdate, StoredDefinition, save_state_update};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

fn fresh_dir() -> PathBuf {
    let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
    let path = std::env::temp_dir().join(format!(
        "rls-state-archive-test-{}-{seq}",
        std::process::id()
    ));
    std::fs::create_dir_all(&path).unwrap();
    path
}

fn definition(name: &str, code: &str) -> StoredDefinition {
    StoredDefinition {
        name: name.to_string(),
        code: code.to_string(),
    }
}

fn tar(args: &[&str]) -> Option<std::process::Output> {
    match Command::new("tar").args(args).output() {
        Ok(output) => Some(output),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => panic!("run tar: {e}"),
    }
}

#[test]
fn generated_archive_is_readable_by_system_tar() {
    let dir = fresh_dir();
    let state_dir = dir.join(".rls-state");
    let tar_path = state_dir.join("rls-state.tar");
    let initial = StateUpdate {
        requires: vec![
            "require \"json\"".to_string(),
            "require \"set\"".to_string(),
        ],
        classes: vec![definition("Foo", "class Foo\nend")],
        methods: vec![definition("bar", "def bar\n  1\nend")],
        ..StateUpdate::default()
    };
    save_state_update(&state_dir, &initial).unwrap();
    let changed = StateUpdate {
        requires: vec!["require \"set\"".to_string()],
        classes: initial.classes.clone(),
        methods: vec![definition("bar", "def bar\n  2\nend")],
        ..StateUpdate::default()
    };
    save_state_update(&state_dir, &changed).unwrap();

    let tar_path_string = tar_path.to_string_lossy().into_owned();
    let Some(list) = tar(&["-tf", &tar_path_string]) else {
        let _ = std::fs::remove_dir_all(dir);
        return;
    };
    assert!(
        list.status.success(),
        "tar -tf failed: {}",
        String::from_utf8_lossy(&list.stderr)
    );
    let stdout = String::from_utf8(list.stdout).unwrap();
    assert_eq!(
        stdout.lines().collect::<Vec<_>>(),
        vec![
            "requires;1",
            "Foo;class;1",
            "bar;func;1",
            "requires;2",
            "bar;func;2"
        ]
    );

    for (name, expected) in [
        ("requires;2", "require \"set\"\n"),
        ("Foo;class;1", "class Foo\nend"),
        ("bar;func;2", "def bar\n  2\nend"),
    ] {
        let output = tar(&["-xOf", &tar_path_string, name]).unwrap();
        assert!(
            output.status.success(),
            "tar extract {name} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(String::from_utf8(output.stdout).unwrap(), expected);
    }

    let _ = std::fs::remove_dir_all(dir);
}
