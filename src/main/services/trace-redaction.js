'use strict';

const HIDDEN = '[已隐藏]';
const CREDENTIAL_PATH = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube)(?:[\\/]|$)|(?:^|[\\/])(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^\\/]+\.(?:pem|key|p12|pfx))$/i;
const SECRET_NAME = String.raw`(?:[\w-]{1,64}[-_])?(?:api[-_]?key|access[-_]?key(?:[-_]?id)?|(?:access|refresh|auth|id)?[-_]?token|(?:client[-_]?)?secret|private[-_]?key|password|passwd|pwd|auth(?:orization)?|cookie|signature|sig)`;
// 转义或嵌套的值可能跨多行且已被上游截断，无法确认边界时隐藏剩余内容。
const VALUE = String.raw`\[已隐藏\]|(?:\\["']|[{\[])[\s\S]*|"(?:\\.|[^"\\])*(?:"|\\?$)|'[^']*(?:'|$)|[^\s&;,"']+`;
const ASSIGNMENT = new RegExp(String.raw`((?:\b${SECRET_NAME}|[?&]key|--key)\\?["']?\s*[:=]\s*|(?:--?${SECRET_NAME}|-u|--user|--key)\s+)(?:${VALUE})`, 'gi');

// 只处理展示副本。保留一段额外输入来识别跨越预览边界的标记和未闭合引号。
function traceText(value, limit = 500) {
  if (typeof value !== 'string') return '';
  const preview = value.slice(0, limit + 256)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, HIDDEN)
    .replace(/(\b[a-z][a-z0-9+.-]{0,24}:\/\/)[^/\s?#"']+@/gi, '$1' + HIDDEN + '@')
    .replace(/(\b(?:proxy-authorization|authorization|set-cookie|cookie)[ \t]*:[ \t]*)(?!\s)[^\r\n"']+/gi, '$1' + HIDDEN)
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s"',;]+/gi, '$1' + HIDDEN)
    .replace(ASSIGNMENT, '$1' + HIDDEN)
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{8,}/g, HIDDEN);
  return preview.length > limit ? preview.slice(0, limit) + '…' : preview;
}

module.exports = { traceText, CREDENTIAL_PATH, HIDDEN };
