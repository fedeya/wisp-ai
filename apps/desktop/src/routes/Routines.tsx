// @effect-migrated
import { characterLabel } from '@wisp/protocol/character-key';
import { describeRoutineTrigger } from '@wisp/protocol/routines';
import { ActionProgress } from '../components/ui/ActionProgress';
import DataState from '../components/ui/DataState';
import { Button, Card } from '../components/ui/Controls';
import { withDesktopSession } from '../desktop-controller';
import { useDesktop, useDesktopRun } from '../use-desktop';

export default function Routines() {
  const app = useDesktop((state) => ({
    loading: state.loading,
    status: state.status,
    busyTarget: state.busyTarget,
    busy: state.busy,
    setConfirmation: state.actions.setConfirmation,
  }));
  const runEffect = useDesktopRun();
  if (app.loading || !app.status) return <DataState />;
  const { routines, routineRuns, gameConnected, characters } = app.status;

  return (
    <>
      <Card density="compact">
        <h2>{routines.length ? 'Create another routine in game' : 'No routines yet'}</h2>
        <p className="text-muted text-sm">
          Try “Every two levels, review my spells and rotation” or “When I change weapons, review my
          equipment.” Routines run while the character is connected, outside combat. Each run has
          its own conversation.
        </p>
      </Card>
      {routines.map((routine) => {
        const { characterKey, id } = routine;
        const target = characterKey + id;
        const runs = routineRuns
          .filter((run) => run.routineId === id && run.characterKey === characterKey)
          .reverse();
        return (
          <Card key={target} density="compact">
            <div className="section-title gap-[18px] flex items-center justify-between [&_>_svg]:text-muted">
              <div>
                <h2>{routine.title}</h2>
                <p className="text-muted text-sm">
                  {routine.enabled ? 'Active' : 'Paused'} ·{' '}
                  {characterLabel(characterKey, characters)}
                </p>
              </div>
              <div className="actions gap-[10px] mt-0 flex flex-wrap items-center">
                <ActionProgress label={app.busyTarget === target ? app.busy : ''} />
                <Button
                  disabled={!!app.busy}
                  onClick={() =>
                    void runEffect(
                      withDesktopSession((session) =>
                        session.write(
                          'Updating routine',
                          (client) =>
                            client.routines.action({
                              payload: {
                                characterKey,
                                id,
                                operation: routine.enabled ? 'pause' : 'resume',
                              },
                            }),
                          'Routine updated.',
                          target,
                        ),
                      ),
                    )
                  }
                >
                  {routine.enabled ? 'Pause' : 'Resume'}
                </Button>
                <Button
                  intent="quiet"
                  destructive
                  disabled={!!app.busy}
                  onClick={() =>
                    app.setConfirmation({
                      label: `Delete “${routine.title}”?`,
                      action: withDesktopSession((session) =>
                        session.write(
                          'Deleting routine',
                          (client) =>
                            client.routines.action({
                              payload: { characterKey, id, operation: 'remove' },
                            }),
                          'Routine deleted.',
                          target,
                        ),
                      ),
                    })
                  }
                >
                  Delete
                </Button>
              </div>
            </div>
            <p className="text-muted text-sm">{routine.instruction}</p>
            <p className="muted text-muted text-sm">
              {routine.triggers.map(describeRoutineTrigger).join(' or ')}
            </p>
            <details className="routine-history border-t-[1px] [border-top-style:solid] border-t-[var(--border)] mt-3 pt-3">
              <summary className="text-muted text-sm">Run history ({runs.length})</summary>
              {runs.map((run) => (
                <div
                  key={run.id}
                  className="section-title gap-[18px] px-0 py-[12px] flex items-center justify-between border-b-[1px] [border-bottom-style:solid] border-b-[var(--border)] [&_>_svg]:text-muted"
                >
                  <div>
                    <p className="text-muted text-sm">
                      {new Date(run.startedAt).toLocaleString()} ·{' '}
                      {run.status === 'no_tip' ? 'No updates' : run.status}
                    </p>
                    {(run.status === 'error' || run.status === 'interrupted') && (
                      <p className="muted text-muted text-sm">{run.summary}</p>
                    )}
                  </div>
                  {run.status !== 'no_tip' && (
                    <Button
                      disabled={!!app.busy || !gameConnected}
                      onClick={() =>
                        void runEffect(
                          withDesktopSession((session) =>
                            session.write(
                              'Opening run',
                              (client) => client.routines.open({ payload: { id: run.id } }),
                              'Conversation selected in WoW. Open /wisp to continue.',
                              target,
                            ),
                          ),
                        )
                      }
                    >
                      Open in game
                    </Button>
                  )}
                </div>
              ))}
              {!runs.length && <p className="muted text-muted text-sm">No runs yet.</p>}
            </details>
          </Card>
        );
      })}
    </>
  );
}
