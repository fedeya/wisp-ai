// @effect-migrated
import { useEffect } from 'react';
import { useDesktop, useDesktopActions } from '../../../use-desktop';
import Toggle from '../../ui/Toggle';
import { Row } from '../../ui/Rows';

export default function TelemetrySettings() {
  const { enabled, pending, error } = useDesktop((state) => state.telemetry);
  const { readSetting, changeSetting } = useDesktopActions();

  useEffect(() => {
    readSetting('telemetry');
  }, [readSetting]);

  return (
    <Row
      title="Usage analytics"
      detail="Help improve Wisp by sharing usage data."
      trailing={
        <Toggle
          label="Share usage analytics"
          checked={pending ?? enabled ?? true}
          disabled={enabled === null || pending !== null}
          onChange={(value) => changeSetting('telemetry', value)}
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
