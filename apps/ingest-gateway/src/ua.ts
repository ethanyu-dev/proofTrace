export interface ParsedUserAgent {
  device_type: 'desktop' | 'mobile' | 'tablet' | 'bot';
  os_name: string;
  browser_name: string;
}

export function parseUserAgent(ua: string): ParsedUserAgent {
  const s = ua || '';

  let device_type: ParsedUserAgent['device_type'] = 'desktop';
  if (
    /bot|crawl|spider|slurp|headless|phantomjs|puppeteer|playwright|selenium|webdriver|lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|bingpreview|facebookexternalhit|whatsapp|slackbot|discordbot/i.test(
      s
    )
  ) {
    device_type = 'bot';
  } else if (/ipad|tablet|playbook|silk/i.test(s)) {
    device_type = 'tablet';
  } else if (/mobile|iphone|ipod|android.*mobile|windows phone/i.test(s)) {
    device_type = 'mobile';
  }

  let os_name = 'Unknown';
  if (/windows nt/i.test(s)) os_name = 'Windows';
  else if (/iphone|ipad|ipod/i.test(s)) os_name = 'iOS';
  else if (/mac os x|macintosh/i.test(s)) os_name = 'macOS';
  else if (/android/i.test(s)) os_name = 'Android';
  else if (/linux/i.test(s)) os_name = 'Linux';

  let browser_name = 'Unknown';
  if (/edg\//i.test(s)) browser_name = 'Edge';
  else if (/opr\/|opera/i.test(s)) browser_name = 'Opera';
  else if (/chrome|crios/i.test(s) && !/edg/i.test(s)) browser_name = 'Chrome';
  else if (/firefox|fxios/i.test(s)) browser_name = 'Firefox';
  else if (/safari/i.test(s) && !/chrome/i.test(s)) browser_name = 'Safari';

  return { device_type, os_name, browser_name };
}

export function extractGeoFromHeaders(headers: Headers): { country: string; region: string } {
  const country =
    headers.get('cf-ipcountry') ||
    headers.get('x-eo-country') ||
    headers.get('eo-country') ||
    headers.get('x-vercel-ip-country') ||
    headers.get('x-geo-country') ||
    'LOCAL';
  const region =
    headers.get('x-vercel-ip-country-region') ||
    headers.get('cf-region') ||
    headers.get('x-eo-region') ||
    headers.get('eo-region') ||
    headers.get('x-geo-region') ||
    '';
  return {
    country: country.slice(0, 16).toUpperCase(),
    region: region.slice(0, 64),
  };
}
