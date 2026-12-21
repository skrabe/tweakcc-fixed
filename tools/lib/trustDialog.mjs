const TRUST_DIALOG_TITLES = [
  /Is this a project you created or one you trust/i,
  /Trust this folder\?/i,
];

export const TRUST_YES_SELECTED = /❯\s*(?:\d+\.\s*)?Yes, I trust this folder/;

export function isTrustDialog(pane) {
  return TRUST_DIALOG_TITLES.some(re => re.test(pane));
}
