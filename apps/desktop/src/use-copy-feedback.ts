// @effect-migrated allow=timers,asyncFunctions,tryBlocks: UI feedback timer around the clipboard, local to the component that shows it
import { useEffect, useRef, useState } from 'react';

/**
 * Copies text to the clipboard and says how it went: `copied` when it worked,
 * `failed` when it did not. With `clearAfter`, the message clears that many
 * milliseconds after the latest copy; without it, it stays.
 */
export function useCopyFeedback({
  copied,
  failed,
  clearAfter,
}: {
  copied: string;
  failed: string;
  clearAfter?: number;
}) {
  const [message, setMessage] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(copied);
    } catch {
      setMessage(failed);
    }
    if (clearAfter === undefined) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(''), clearAfter);
  }

  return { message, copy };
}
