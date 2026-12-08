export function normalizeManualAddresses(value = {}) {
  const ipv4 = String(value?.ipv4 || '').trim();
  const ipv6 = String(value?.ipv6 || '').trim().replace(/^\[([^\]]+)\]$/, '$1');
  if (ipv4 && (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ipv4) || ipv4.split('.').some(part => Number(part) > 255))) throw new Error('manual_ipv4_invalid');
  if (ipv6) {
    try {
      if (!/^[0-9a-f:.]+$/i.test(ipv6) || !ipv6.includes(':')) throw new Error();
      return { ipv4, ipv6: new URL(`http://[${ipv6}]/`).hostname.slice(1, -1) };
    } catch { throw new Error('manual_ipv6_invalid'); }
  }
  return { ipv4, ipv6 };
}
