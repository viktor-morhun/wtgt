import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fileStore } from '../src/store';

describe('fileStore', () => {
  it('пишет и читает состояния комнат; нет файла — пусто; битые записи пропускаются', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wtgt-store-'));
    const path = join(dir, 'data', 'rooms.json');
    const store = fileStore(path);
    expect(store.load()).toEqual([]);
    const room = {
      code: 'abcdef',
      session: { alias: 'tokyo-revengers', episodeId: 'e1', position: 12.5, rate: 1 as const, dub: null },
      at: 1_700_000_000_000,
    };
    store.save([room]);
    expect(store.load()).toEqual([room]);
    writeFileSync(
      path,
      JSON.stringify({ rooms: [room, { code: 'NOPE' }, { ...room, code: 'zzzzzz', at: -1 }] }),
    );
    expect(store.load()).toEqual([room]);
    writeFileSync(path, 'не json');
    expect(store.load()).toEqual([]);
  });
});
