// @effect-migrated
import { useEffect } from 'react';
import { useDesktop, useDesktopActions } from '../../use-desktop';
import { Row } from '../ui/Rows';
import Toggle from '../ui/Toggle';

/** "Start Wisp with Windows": launches Wisp in the tray when the user signs in. */
export default function StartupSettings() {
  const { enabled, pending, error } = useDesktop((state) => state.startup);
  const { readSetting, changeSetting } = useDesktopActions();

  useEffect(() => {
    readSetting('startup');
  }, [readSetting]);

  return (
    <Row
      title="Start with Windows"
      detail="Open Wisp in the tray when you sign in, so it’s ready before you launch WoW."
      trailing={
        <Toggle
          label="Start Wisp with Windows"
          checked={pending ?? enabled ?? false}
          disabled={enabled === null || pending !== null}
          onChange={(value) => changeSetting('startup', value)}
        />
      }
    >
      {error && (
        <p role="alert" className="m-0 px-4 pb-3 text-sm text-danger">
          {error}
        </p>
      )}
    </Row>
  );
}
