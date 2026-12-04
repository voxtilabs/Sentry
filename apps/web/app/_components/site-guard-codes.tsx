'use client';

import { useEffect, useState } from 'react';

import { operationRequest } from './operations-client';

export function useSiteGuardCodes(apiUrl: string, revision = '') {
  const [codes, setCodes] = useState<ReadonlyMap<string, string>>(new Map());
  const [codeError, setCodeError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void operationRequest<Array<{ siteId: string; code: string }>>(
      `${apiUrl}/auth/site-codes`, 'GET', undefined, controller.signal,
    ).then(rows => {
      if (!controller.signal.aborted) {
        setCodes(new Map(rows.map(row => [row.siteId, row.code])));
        setCodeError(false);
      }
    }).catch(() => {
      if (!controller.signal.aborted) {
        setCodes(new Map());
        setCodeError(true);
      }
    });
    return () => controller.abort();
  }, [apiUrl, revision]);

  return { codes, codeError };
}

export function SiteGuardCode({ code }: { code: string | undefined }) {
  return code ? <small className="site-guard-code">Código de recinto <code>{code}</code></small> : null;
}
