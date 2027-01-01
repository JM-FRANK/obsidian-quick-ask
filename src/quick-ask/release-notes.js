// Filled by the standalone builder so preview tags need not match the numeric
// Obsidian manifest version. Source helpers fall back to the manifest version.
const RELEASE_TAG = null;
const RELEASES_URL = 'https://github.com/JM-FRANK/obsidian-quick-ask/releases';
const CHANGELOG = '';

// Append new minor notices in release order. Published entries stay unchanged.
const UPDATE_NOTICES = [
  { minor: '1.1', key: 'updates.notice.1.1' },
  { minor: '1.2', key: 'updates.notice.1.2' },
];

function versionParts(version) {
  const match = typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.([1-9]\d*))?$/.exec(version);
  return match ? [...match.slice(1, 4).map(Number), { alpha: 0, beta: 1, rc: 2 }[match[4]] ?? 3, Number(match[5] ?? 0)] : null;
}

function releaseTagFor(version, tag = RELEASE_TAG) {
  const selected = tag || version;
  if (!versionParts(selected) || selected.split('-', 1)[0] !== version) throw new Error('Release tag must match the manifest version');
  return selected;
}

function compareParts(left, right) {
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

function releaseNoticePlan(currentVersion, localVersion, legacyVersion) {
  const current = versionParts(currentVersion);
  if (!current) return { remember: false, show: false };
  const previous = versionParts(localVersion ?? legacyVersion);
  // Even an unchanged legacy tag needs its first device-local write.
  const remember = currentVersion !== localVersion;
  const show = previous !== null && compareParts(current, previous) > 0 &&
    (current[0] !== previous[0] || current[1] !== previous[1]);
  return { remember, show };
}

function noticesBetween(previousVersion, currentVersion, notices = UPDATE_NOTICES) {
  const previous = versionParts(previousVersion).slice(0, 2);
  const current = versionParts(currentVersion).slice(0, 2);
  return notices.filter(({ minor }) => {
    const parts = minor.split('.').map(Number);
    return compareParts(parts, previous) > 0 && compareParts(parts, current) <= 0;
  });
}

function changelogBetween(markdown, previousVersion, currentVersion) {
  const previous = versionParts(previousVersion);
  const current = versionParts(currentVersion);
  // Preview releases use their numeric manifest section, just like the release script.
  const manifestVersion = currentVersion.split('-', 1)[0];
  return markdown.split(/^## /m).slice(1).filter(section => {
    const version = section.split(/\s/, 1)[0];
    const parts = version === manifestVersion ? current : versionParts(version);
    return parts && compareParts(parts, previous) > 0 && compareParts(parts, current) <= 0;
  }).map(section => '## ' + section.trimEnd()).join('\n\n');
}

module.exports = { CHANGELOG, RELEASES_URL, releaseTagFor, releaseNoticePlan, noticesBetween, changelogBetween };
