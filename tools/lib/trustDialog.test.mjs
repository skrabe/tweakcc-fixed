import { describe, expect, it } from 'vitest';
import { TRUST_YES_SELECTED, isTrustDialog } from './trustDialog.mjs';

const legacyPane = [
  ' Do you trust the files in this folder?',
  ' Is this a project you created or one you trust?',
  ' ❯ 1. Yes, I trust this folder',
  '   2. No, exit',
].join('\n');

const currentPane = [
  ' Trust this folder?',
  ' /private/var/folders/xx/T/tweakcc-turnprobe-cwd-abc',
  ' Files here can run code without asking. Learn more',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  ' enter to confirm · esc to cancel',
].join('\n');

describe('trust dialog matcher', () => {
  it('recognises the pre-2.1.353 dialog', () => {
    expect(isTrustDialog(legacyPane)).toBe(true);
  });

  it('recognises the 2.1.353 dialog', () => {
    expect(isTrustDialog(currentPane)).toBe(true);
  });

  it('ignores the composer', () => {
    expect(isTrustDialog('> \n  ? for shortcuts · shift+tab to cycle')).toBe(
      false
    );
  });

  it('reports a numbered legacy Yes row as selected', () => {
    expect(TRUST_YES_SELECTED.test(legacyPane)).toBe(true);
  });

  it('only reports Yes as selected when the marker sits on it', () => {
    expect(TRUST_YES_SELECTED.test(currentPane)).toBe(false);
    expect(
      TRUST_YES_SELECTED.test(
        currentPane
          .replace('❯ No, exit', '  No, exit')
          .replace('  Yes, I trust', '❯ Yes, I trust')
      )
    ).toBe(true);
  });
});
