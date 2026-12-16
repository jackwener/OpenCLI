import {
  siApachemaven,
  siAlibabadotcom,
  siApplepodcasts,
  siArxiv,
  siBinance,
  siBilibili,
  siBluesky,
  siBookingdotcom,
  siBrave,
  siBytedance,
  siChessdotcom,
  siClaude,
  siConfluence,
  siCursor,
  siDblp,
  siDeepseek,
  siDevdotto,
  siDictionarydotcom,
  siDiscord,
  siDocker,
  siDouban,
  siDuckduckgo,
  siFacebook,
  siFlathub,
  siGithub,
  siGitee,
  siGoogle,
  siGooglegemini,
  siGooglescholar,
  siHomebrew,
  siHuggingface,
  siInstagram,
  siImdb,
  siIndeed,
  siJira,
  siLichess,
  siLobsters,
  siMdnwebdocs,
  siMedium,
  siNotebooklm,
  siNpm,
  siNuget,
  siPackagist,
  siPixiv,
  siProducthunt,
  siPubmed,
  siPypi,
  siQwen,
  siReddit,
  siRubygems,
  siRust,
  siSinaweibo,
  siSpotify,
  siStackoverflow,
  siSteam,
  siSubstack,
  siSuno,
  siTaobao,
  siTiktok,
  siTripdotcom,
  siUpwork,
  siV2ex,
  siWechat,
  siWeread,
  siWikidata,
  siWikipedia,
  siX,
  siXiaohongshu,
  siYcombinator,
  siYoutube,
  siZhihu,
  type SimpleIcon,
} from 'simple-icons';

export const SITE_BRAND_ICONS: Record<string, SimpleIcon> = {
  '1688': siAlibabadotcom,
  arxiv: siArxiv,
  bilibili: siBilibili,
  bluesky: siBluesky,
  claude: siClaude,
  deepseek: siDeepseek,
  'discord-app': siDiscord,
  dockerhub: siDocker,
  doubao: siBytedance,
  'doubao-app': siBytedance,
  douyin: siTiktok,
  facebook: siFacebook,
  gemini: siGooglegemini,
  github: siGithub,
  google: siGoogle,
  'google-scholar': siGooglescholar,
  goproxy: siGoogle,
  grok: siX,
  hf: siHuggingface,
  homebrew: siHomebrew,
  instagram: siInstagram,
  'apple-podcasts': siApplepodcasts,
  binance: siBinance,
  booking: siBookingdotcom,
  brave: siBrave,
  chess: siChessdotcom,
  confluence: siConfluence,
  crates: siRust,
  ctrip: siTripdotcom,
  cursor: siCursor,
  dblp: siDblp,
  devto: siDevdotto,
  dictionary: siDictionarydotcom,
  douban: siDouban,
  duckduckgo: siDuckduckgo,
  flathub: siFlathub,
  gitee: siGitee,
  maven: siApachemaven,
  mdn: siMdnwebdocs,
  medium: siMedium,
  imdb: siImdb,
  indeed: siIndeed,
  jira: siJira,
  lichess: siLichess,
  lobsters: siLobsters,
  notebooklm: siNotebooklm,
  npm: siNpm,
  nuget: siNuget,
  packagist: siPackagist,
  pixiv: siPixiv,
  producthunt: siProducthunt,
  pubmed: siPubmed,
  pypi: siPypi,
  qwen: siQwen,
  reddit: siReddit,
  rubygems: siRubygems,
  sinablog: siSinaweibo,
  sinafinance: siSinaweibo,
  spotify: siSpotify,
  stackoverflow: siStackoverflow,
  steam: siSteam,
  substack: siSubstack,
  suno: siSuno,
  taobao: siTaobao,
  tiktok: siTiktok,
  twitter: siX,
  upwork: siUpwork,
  v2ex: siV2ex,
  'wechat-channels': siWechat,
  weibo: siSinaweibo,
  weixin: siWechat,
  weread: siWeread,
  'weread-official': siWeread,
  wikidata: siWikidata,
  wikipedia: siWikipedia,
  xiaohongshu: siXiaohongshu,
  hackernews: siYcombinator,
  youtube: siYoutube,
  zhihu: siZhihu,
};

const SITE_ICON_ASSETS = import.meta.glob('../assets/site-icons/*.{png,svg}', {
  eager: true,
  import: 'default',
  query: '?url',
}) as Record<string, string>;

const SITE_ICON_ALIASES: Record<string, string> = {
  'chatgpt-app': 'chatgpt',
  chatwise: 'chatgpt',
  codex: 'chatgpt',
  'doubao-app': 'doubao',
  douyin: 'tiktok',
  rednote: 'xiaohongshu',
  sinafinance: 'weibo',
  sinablog: 'weibo',
  twitter: 'twitter',
  x: 'twitter',
};

export function resolveSiteIconAsset(site: string): string | null {
  const key = site.toLowerCase();
  const candidates = [key, SITE_ICON_ALIASES[key]].filter(Boolean) as string[];
  for (const name of candidates) {
    for (const ext of ['png', 'svg']) {
      const hit = SITE_ICON_ASSETS[`../assets/site-icons/${name}.${ext}`];
      if (hit) return hit;
    }
  }
  return null;
}

export function resolveSiteBrandIcon(site: string): SimpleIcon | null {
  const key = site.toLowerCase();
  return SITE_BRAND_ICONS[key] ?? SITE_BRAND_ICONS[SITE_ICON_ALIASES[key] ?? ''] ?? null;
}

export function siteLogoHue(site: string): number {
  let hash = 0;
  for (let i = 0; i < site.length; i += 1) {
    hash = (hash * 31 + site.charCodeAt(i)) % 360;
  }
  return hash;
}

export function siteLogoInitial(site: string): string {
  const cleaned = site.replace(/^[^a-zA-Z0-9]+/, '');
  return (cleaned[0] ?? site[0] ?? '?').toUpperCase();
}
