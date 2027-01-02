// Downloads dtmux makes, pinned by version and SHA-256. A mismatch is refused
// before the file is used.
import fs from 'node:fs';
import { createHash } from 'node:crypto';

export const NODE_VERSION = 'v25.5.0';
export const NODE_SHA256 = {
  'darwin-arm64': '568ff9aae73e82499346be25250c7caacab2ca4bbb697bc73056cf3b983b8211',
  'darwin-x64': 'c36d2db9afc900b2cfa45b60a9423b4991ad86976acd3fe5b500abda91f21243',
  'linux-arm64': '20f9aa9f2174786754f1941a178a62b906216fcdcd923400817f4bfa72e12336',
  'linux-x64': 'e8e50aee2e5328bcbc2ead32d86d0b577220ccdd80c438583dca3aa2965873f2',
};

export const GH_VERSION = '2.108.0';
export const GH_SHA256 = {
  amd64: '09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e',
  arm64: '46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02',
};

export const ALPINE_IMAGE = 'alpine:3.24';
export const ALPINE_SHA256 = 'f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf';

export function sha256File(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function assertSha256(file, expected) {
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('bad sha256 pin');
  const got = sha256File(file);
  if (got !== expected) throw new Error(`${file} sha256 ${got}, expected ${expected}`);
}

export function nodePin(platform, arch) {
  const key = `${platform}-${arch}`;
  const sha256 = NODE_SHA256[key];
  if (!sha256) return null;
  return { version: NODE_VERSION, sha256, name: `node-${NODE_VERSION}-${platform}-${arch}` };
}

// The script a remote Linux machine runs to install the pinned gh.
export function installGhScript() {
  return `
if ! gh --version >/dev/null 2>&1; then
  case "$(uname -m)" in x86_64) a=amd64; sum=${GH_SHA256.amd64};; aarch64|arm64) a=arm64; sum=${GH_SHA256.arm64};; *) echo "no gh build for $(uname -m)" >&2; exit 3;; esac
  v=${GH_VERSION}
  echo "installing gh $v into ~/.local/bin"
  mkdir -p "$HOME/.local/bin"; t=$(mktemp -d)
  curl -fsSL -o "$t/gh.tgz" "https://github.com/cli/cli/releases/download/v$v/gh_\${v}_linux_$a.tar.gz"
  echo "$sum  $t/gh.tgz" | sha256sum --status --check || { echo "gh download is not the expected file" >&2; exit 3; }
  tar -xzf "$t/gh.tgz" -C "$t"
  mv "$t/gh_\${v}_linux_$a/bin/gh" "$HOME/.local/bin/gh"; rm -rf "$t"
  hash -r # not the gh bash looked up before
fi`;
}

// The base is pinned by digest. github-cli comes from that Alpine release's
// signed package index, so its version is whatever that release currently has.
export function checkContainerfile() {
  return `FROM ${ALPINE_IMAGE}@sha256:${ALPINE_SHA256}\nRUN apk add --no-cache github-cli\n`;
}
