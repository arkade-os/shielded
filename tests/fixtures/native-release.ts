import type {NativePlatform} from '../../src/native-release.ts';
import androidSigning from '../../src-tauri/android-signing.json' with {type:'json'};

export function nativeReleaseFixture() {
  const commit = 'a'.repeat(40), tag = `native-mutinynet-${commit.slice(0, 12)}-run123-attempt1`;
  const packages = ([
    ['windows-x86_64', 'Shielded_0.1.0_x64-setup.exe', 'release', false],
    ['linux-x86_64', 'Shielded.deb', 'release', false], ['linux-x86_64', 'Shielded.AppImage', 'release', false],
    ['macos-universal', 'Shielded.dmg', 'release', false], ['macos-universal', 'Shielded.app.zip', 'release', false],
    ['android-arm64', 'Shielded.apk', 'release', true], ['android-arm64', 'Shielded.apk', 'debug', false],
    ['ios', 'Shielded.ipa', 'release', true], ['ios', 'Shielded-simulator.app.zip', 'release', false],
  ] as [NativePlatform, string, string, boolean][]).map(([platform, suffix, profile, requiresSigning]) => {
    const file = `shielded-mutinynet-${platform}-run123-mutinynet-${profile}${requiresSigning ? '-unsigned' : ''}-${suffix}`;
    return { platform, file, profile, requiresSigning, url: `https://github.com/arkade-os/shielded/releases/download/${tag}/${file}`, bytes: 100, sha256: 'b'.repeat(64) };
  });
  return { schema: 1, channel: 'native-mutinynet', network: 'mutinynet', commit, buildNumber: 123, version: '0.1.0', publishedAt: '2026-11-07T12:00:00Z', releaseUrl: `https://github.com/arkade-os/shielded/releases/tag/${tag}`, environment: { node: '24.22.2', rust: '1.96.0', sourceDateEpoch: 1794240000, lockfileSha256: 'c'.repeat(64), rustLockfileSha256: 'd'.repeat(64) }, packages };
}

export function windowsUpdateFixture(release = nativeReleaseFixture()) {
  const tag = release.releaseUrl.split('/').at(-1)!, file = 'shielded-mutinynet-windows-x86_64-run123-mutinynet-release-Shielded_0.1.0_x64-update-setup.exe';
  return { platform: 'windows-x86_64' as NativePlatform, file, url: `https://github.com/arkade-os/shielded/releases/download/${tag}/${file}`, profile: 'release', requiresSigning: false, bytes: 90, sha256: 'f'.repeat(64) };
}

export function androidUpdateFixture(release = nativeReleaseFixture()) {
  const tag = release.releaseUrl.split('/').at(-1)!, file = `shielded-mutinynet-android-arm64-${tag.slice('native-mutinynet-'.length)}-mutinynet-release-signed.apk`;
  return { platform: 'android-arm64', file, url: `https://github.com/arkade-os/shielded/releases/download/${tag}/${file}`, profile: 'release', requiresSigning: false, bytes: 100, sha256: 'e'.repeat(64), packageName: androidSigning.packageName, versionCode: 100000 + release.buildNumber, signerSha256: androidSigning.certificateSha256 };
}
