import { useQuery } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import { usePageVisible } from '../../shared/hooks/usePageVisible';
import { AutomationTab } from './AutomationTab';

export function AutomationsPage() {
  const ipc = getIpc();
  const visible = usePageVisible('/bots');
  const teamQuery = useQuery({
    enabled: visible,
    queryKey: ['team-snapshot'],
    queryFn: () => ipc.team.snapshot()
  });

  const groups = teamQuery.data?.groups ?? [];
  const agents = teamQuery.data?.agents ?? [];

  return (
    <div className="page-scroll automations-page">
      <div className="page-heading">
        <h1>自动化</h1>
      </div>
      <AutomationTab groups={groups} agents={agents} visible={visible} />
    </div>
  );
}
