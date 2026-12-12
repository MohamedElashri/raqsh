use std::{
    env, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

pub struct Environment {
    pub library: PathBuf,
    pub project: Option<PathBuf>,
}

pub fn supported(name: &str) -> bool {
    matches!(
        name,
        "empty" | "tiny" | "ordinary" | "normal" | "stress" | "showcase"
    )
}

fn invalid() -> io::Error {
    io::Error::other("Fixture launches require a private temporary profile and runtime directory")
}

fn absolute_env(key: &str) -> io::Result<PathBuf> {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(invalid)
}

fn local_path(path: &Path, root: &Path, directory: bool, required: bool) -> io::Result<PathBuf> {
    let name = path.file_name().ok_or_else(invalid)?;
    if path.parent().ok_or_else(invalid)?.canonicalize()? != root {
        return Err(invalid());
    }
    let path = root.join(name);
    check_path(&path, directory, required)?;
    Ok(path)
}

fn check_path(path: &Path, directory: bool, required: bool) -> io::Result<()> {
    match path.symlink_metadata() {
        Ok(meta)
            if meta.uid() == board_ipc::uid()
                && ((directory && meta.is_dir()) || (!directory && meta.is_file())) =>
        {
            Ok(())
        }
        Err(error) if !required && error.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err(invalid()),
    }
}

pub fn environment(with_project: bool) -> io::Result<Environment> {
    let runtime = absolute_env("RAQSH_RUNTIME_DIR")?;
    let root = runtime.parent().ok_or_else(invalid)?.canonicalize()?;
    let in_temp = [env::temp_dir(), PathBuf::from("/tmp")].iter().any(|dir| {
        dir.canonicalize()
            .is_ok_and(|dir| root != dir && root.starts_with(dir))
    });
    let meta = root.metadata()?;
    if !in_temp || meta.uid() != board_ipc::uid() || meta.mode() & 0o077 != 0 {
        return Err(invalid());
    }
    let runtime = local_path(&runtime, &root, true, true)?;
    let project = with_project
        .then(|| local_path(&absolute_env("RAQSH_BENCH_PROJECT")?, &root, true, true))
        .transpose()?;
    let mut paths = vec![&runtime];
    paths.extend(project.as_ref());
    #[cfg(target_os = "linux")]
    let (data, cache, config) = {
        let under_root = |key| local_path(&absolute_env(key)?, &root, true, false);
        (
            under_root("XDG_DATA_HOME")?,
            under_root("XDG_CACHE_HOME")?,
            under_root("XDG_CONFIG_HOME")?,
        )
    };
    #[cfg(target_os = "linux")]
    let library = {
        paths.extend([&data, &cache, &config]);
        let app_data = data.join(board_ipc::APP_ID);
        check_path(&app_data, true, false)?;
        app_data.join("library")
    };
    #[cfg(target_os = "macos")]
    let library = local_path(&absolute_env("RAQSH_TEST_LIBRARY")?, &root, true, false)?;
    #[cfg(target_os = "macos")]
    paths.push(&library);
    paths.sort_unstable();
    if paths.windows(2).any(|pair| pair[0] == pair[1]) {
        return Err(invalid());
    }
    check_path(&library, true, false)?;
    check_path(&library.join("boards.sqlite3"), false, false)?;
    Ok(Environment { library, project })
}
