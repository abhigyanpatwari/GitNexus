export interface Endpoint {
  eventName: string;
  operation: 'client.emit' | 'client.on' | 'server.emit' | 'server.on';
  origin?: string;
  namespace?: string;
}

// Only the default transport path and literal absolute HTTP(S) URLs are modeled.
export function endpointUrl(value: string | null | undefined): URL | undefined {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if (
    ['https:', 'http:'].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  )
    return url;
}
