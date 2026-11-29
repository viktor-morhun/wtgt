import { useEffect, useState } from 'react';
import { ROOM_CODE_LENGTH } from '@wtgt/shared';
import { createLink, redeemLink } from '../me';

/**
 * Связать устройства без аккаунта: здесь — «показать код», на другом — ввести его. После этого оба
 * устройства — один зритель: общие комнаты, история и ник. Код живёт 10 минут.
 */
export function LinkSheet({ onClose, onDone }: { onClose(): void; onDone(text: string): void }) {
  const [code, setCode] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState<'out' | 'in' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const show = async () => {
    setBusy('out');
    setError(null);
    try {
      setCode((await createLink()).code);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(null);
  };

  const enter = async () => {
    const c = input.trim().toLowerCase();
    if (c.length !== ROOM_CODE_LENGTH) return setError(`Код — ${ROOM_CODE_LENGTH} символов`);
    setBusy('in');
    setError(null);
    try {
      await redeemLink(c);
      onDone('Устройства связаны: история и комнаты теперь общие');
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  };

  return (
    <div className="sheet-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sheet transfer-sheet">
        <h3>с этого устройства</h3>
        {code ? (
          <div className="transfer-code" aria-label={`Код ${code.split('').join(' ')}`}>
            {code.split('').map((ch, i) => (
              <span key={i} style={{ '--i': i } as React.CSSProperties}>
                {ch}
              </span>
            ))}
            <div className="hint small">введи его на другом устройстве · 10 минут</div>
          </div>
        ) : (
          <button className="btn btn-wide rp" onClick={() => void show()} disabled={!!busy}>
            {busy === 'out' ? <span className="spinner" /> : 'Показать код'}
          </button>
        )}
        <h3>на это устройство</h3>
        <form
          className="transfer-in"
          onSubmit={(e) => {
            e.preventDefault();
            void enter();
          }}
        >
          <div className="search-field">
            <input
              value={input}
              onChange={(e) => setInput(e.target.value.replace(/\s/g, ''))}
              placeholder="Код с другого устройства"
              maxLength={ROOM_CODE_LENGTH}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              aria-label="Код с другого устройства"
            />
          </div>
          <button className="btn rp" disabled={input.trim().length !== ROOM_CODE_LENGTH || !!busy}>
            {busy === 'in' ? <span className="spinner" /> : 'Связать'}
          </button>
        </form>
        {error && <div className="release-error">{error}</div>}
      </div>
    </div>
  );
}
