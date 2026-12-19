import { QueryClientProvider } from '@tanstack/react-query';
import { useOxy } from '@oxy.so/services/ui/client';
import { type ReactNode, useEffect, useRef } from 'react';
import { queryClient } from '@/query';

/**
 * Orbit's query client, mounted below `OxyProvider` (Services 15 mounts none). Every Orbit read is the signed-in
 * merchant's, so switching or leaving the account drops what the previous one read instead of painting it.
 */
export function AccountQueries({ children }: { children: ReactNode }) {
  const { activeSessionId } = useOxy();
  const previous = useRef(activeSessionId);
  useEffect(() => {
    if (previous.current === activeSessionId) return;
    previous.current = activeSessionId;
    queryClient.clear();
  }, [activeSessionId]);
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
