import { useEffect, useRef, useState } from 'react';
import { workerTerminalId } from '../utils/terminalProjectMatch';

// Display live member sessions over their coordinator. The original split stays
// mounted, and no temporary session enters layout persistence or shell creation.
export function useWorkerTerminals({ sessionStatus, displayTabs, activeTab, selectTab }) {
  const parents = new Map();
  for (const tab of displayTabs) {
    for (const pane of tab.panes) parents.set(pane.sessionId, tab);
  }
  const workers = new Map();
  for (const session of sessionStatus) {
    if (session.alive !== true || session.executionStatus === 'dead') continue;
    const id = workerTerminalId(session.sessionId);
    if (!id || !parents.has(id.parent)) continue;
    if (!workers.has(id.parent)) workers.set(id.parent, []);
    workers.get(id.parent).push({ id: 'pane-' + session.sessionId, sessionId: session.sessionId, member: id.member });
  }
  const activeParent = activeTab?.panes.find(pane => workers.has(pane.sessionId))?.sessionId;
  const firstParent = activeParent ?? workers.keys().next().value;
  const firstTab = parents.get(firstParent)?.id;
  const opened = useRef(new Set());
  const [coordinator, setCoordinator] = useState(null);
  const [sizes, setSizes] = useState(null);
  const [maximized, setMaximized] = useState(null);

  // Open once on discovery in the selected worktree. Selecting another tab
  // manually must stick through polling and developer turn changes.
  useEffect(() => {
    if (!firstParent || opened.current.has(firstParent)) return;
    opened.current.add(firstParent);
    if (!activeParent) selectTab(firstTab);
  }, [activeParent, firstParent, firstTab, selectTab]);

  const members = workers.get(activeParent) ?? [];
  members.sort((a, b) => Number(a.member.slice(1)) - Number(b.member.slice(1)));
  const signature = members.map(pane => pane.sessionId).join(',');
  const show = !!activeParent && coordinator !== activeParent;
  const panes = members.map((member, index) => ({
    ...member, widthFraction: sizes?.signature === signature ? sizes.widths[index] : 1 / members.length,
  }));
  return {
    available: !!activeParent,
    tab: show ? { id: 'worker-' + activeParent, panes } : null,
    toggle: () => {
      setMaximized(null);
      setCoordinator(show ? activeParent : null);
    },
    maximized,
    setMaximized,
    resize: update => setSizes(previous => {
      const widths = previous?.signature === signature ? previous.widths : panes.map(pane => pane.widthFraction);
      return { signature, widths: update(widths) };
    }),
    reset: () => setSizes(null),
  };
}
