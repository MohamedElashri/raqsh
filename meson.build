project('raqsh', meson_version: '>=1.3.0', default_options: ['buildtype=release'])

python = import('python').find_installation()
fs = import('fs')
cargo = find_program('cargo')
package_manager = find_program('pnpm')
source = meson.project_source_root()
build = meson.project_build_root()
run_in_repo = [python, '-c', '''
from pathlib import Path
import subprocess
import sys

source, stamp, *command = sys.argv[1:]
subprocess.run(command, cwd=source, check=True)
if stamp:
    Path(stamp).touch()
''', source]

release = get_option('buildtype') in ['release', 'minsize']
native_env = {
  'CARGO_TARGET_DIR': build / 'cargo-target',
}
if host_machine.system() == 'linux' and fs.is_file('/usr/bin/pkg-config')
  native_env += {'PKG_CONFIG': '/usr/bin/pkg-config'}
endif
if not get_option('debug')
  native_env += {'CARGO_INCREMENTAL': '0'}
  native_env += {'CARGO_PROFILE_DEV_DEBUG': 'line-tables-only'}
  native_env += {'CARGO_PROFILE_TEST_DEBUG': 'line-tables-only'}
  native_env += {'CARGO_PROFILE_RELEASE_STRIP': 'symbols'}
endif

# Tauri resolves non-overridden resources and capabilities from src-tauri as usual.
tauri_config = run_command(python, '-c',
  'import json, sys; print(json.dumps({"build": {"frontendDist": sys.argv[1], "beforeBuildCommand": None}}))',
  build / 'frontend', check: true).stdout().strip()
tauri = [package_manager, ['--filter', 'raqsh-desktop', 'exec', 'tauri']]

run_target('setup', command: [run_in_repo, '', package_manager, ['install', '--frozen-lockfile']])
run_target('dev', command: [run_in_repo, '', package_manager, 'run', 'desktop:dev'], env: native_env)

prepare = custom_target('prepare-frontend',
  output: 'prepare-frontend.stamp',
  command: [run_in_repo, '@OUTPUT@', package_manager, ['run', 'brand:generate']],
  build_always_stale: true, env: native_env,
)

frontend = custom_target('frontend',
  output: 'frontend.stamp',
  command: [run_in_repo, '@OUTPUT@', package_manager, ['--filter', 'raqsh-desktop', 'run', 'frontend:build', '--outDir', build / 'frontend', '--emptyOutDir']],
  depends: prepare,
  build_always_stale: true, env: native_env,
)

mcp = custom_target('mcp',
  output: 'mcp.stamp',
  command: [run_in_repo, '@OUTPUT@', cargo, 'build', '--locked', '-p', 'raqsh-mcp',
            (release ? ['--release'] : [])],
  build_always_stale: true, env: native_env,
)

desktop = custom_target('desktop',
  output: 'desktop.stamp',
  command: [run_in_repo, '@OUTPUT@', tauri, 'build', '--no-bundle',
            (release ? [] : ['--debug']), '--config', tauri_config, '--', '--locked'],
  depends: [frontend, mcp], build_always_stale: true, build_by_default: true, console: true, env: native_env,
)

bash = find_program('bash')
run_target('bundle', command: [run_in_repo, '', bash, 'scripts/bundle-desktop.sh',
                               (release ? [] : ['--debug'])],
  depends: desktop, env: native_env)

test('rust', cargo, args: ['test', '--locked', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--workspace'],
  depends: frontend, workdir: source, env: native_env + {'TAURI_CONFIG': tauri_config},
  suite: 'native', timeout: 900)
node = find_program('node')
test('frontend', node, args: ['--test', 'apps/desktop/tests/*.test.mjs'],
  depends: prepare, workdir: source, suite: 'js', timeout: 180)
