'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';

type Group = { id: string; name: string };
const Groups = createContext<readonly Group[]>([]);
const PublishGroups = createContext<((groups: Group[]) => void) | null>(null);

export function SupervisorSummaryGroups({ children }: { children: ReactNode }) {
  const [groups, setGroups] = useState<Group[]>([]);
  return <PublishGroups.Provider value={setGroups}><Groups.Provider value={groups}>
    {children}
  </Groups.Provider></PublishGroups.Provider>;
}

export const useSummaryGroups = () => useContext(Groups);
export const usePublishSummaryGroups = () => useContext(PublishGroups);
