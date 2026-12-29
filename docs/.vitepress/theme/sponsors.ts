export interface DocSponsor {
  id: string
  name: string
  categoryEn: string
  categoryZh: string
  urlEn: string
  urlZh: string
  logoDark: string
  logoLight: string
  logoStyle: 'wide' | 'icon'
  shortEn: string
  shortZh: string
}

export const SPONSORS_PAGE_URL = 'https://opencli.build/sponsors/'

export const DOC_SPONSORS: DocSponsor[] = [
  {
    id: 'niuproxy',
    name: 'NiuProxy',
    categoryEn: 'Residential Proxies',
    categoryZh: '住宅代理',
    urlEn: 'https://niuproxy.com/?utm_source=OpenCLI&utm_medium=OpenCLI&ref=OpenCLI',
    urlZh: 'https://niuproxy.com/?utm_source=OpenCLI&utm_medium=OpenCLI&ref=OpenCLI',
    logoDark: '/sponsors/niuproxy-logo-dark.png',
    logoLight: '/sponsors/niuproxy-logo-light.png',
    logoStyle: 'wide',
    shortEn: '100TB $0.20/GB · 10TB $0.25/GB',
    shortZh: '100TB $0.20/GB · 10TB $0.25/GB',
  },
  {
    id: 'everyinfra',
    name: 'EveryInfra',
    categoryEn: 'Data API & MCP',
    categoryZh: '数据 API 与 MCP',
    urlEn: 'https://everyinfra.com/app?ref=opencli&sub=opencli',
    urlZh: 'https://everyinfra.com/app?ref=opencli&sub=opencli',
    logoDark: '/sponsors/everyinfra-logo-dark.png',
    logoLight: '/sponsors/everyinfra-logo-light.png',
    logoStyle: 'wide',
    shortEn: '126-platform Data API & hosted MCP',
    shortZh: '126 平台数据 API 与托管 MCP',
  },
  {
    id: 'thordata',
    name: 'Thordata',
    categoryEn: 'SERP API',
    categoryZh: 'SERP API',
    urlEn: 'https://www.thordata.com/products/serp-api?op=rhea&from=CLI',
    urlZh: 'https://www.thordata.com/products/serp-api?op=rhea&from=CLI',
    logoDark: '/sponsors/thordata.svg',
    logoLight: '/sponsors/thordata.svg',
    logoStyle: 'wide',
    shortEn: 'Live Google & Bing SERP API for AI agents',
    shortZh: '面向 AI Agent 的实时 SERP API',
  },
  {
    id: 'ipcrazy',
    name: 'IPCrazy',
    categoryEn: 'Proxies & MCP',
    categoryZh: '住宅代理 & MCP',
    urlEn: 'https://ipcrazy.com/?utm_source=opencli&utm_medium=sponsor&ref=opencli',
    urlZh: 'https://ipcrazy.com/zh?utm_source=opencli&utm_medium=sponsor&ref=opencli',
    logoDark: '/sponsors/ipcrazy.png',
    logoLight: '/sponsors/ipcrazy.png',
    logoStyle: 'icon',
    shortEn: '229-country proxies + @ipcrazy/mcp-server',
    shortZh: '229 国纯净住宅代理 · 原生 MCP',
  },
  {
    id: 'crazyrouter',
    name: 'CrazyRouter',
    categoryEn: 'AI API Gateway',
    categoryZh: 'AI API 网关',
    urlEn: 'https://crazyrouter.com/?utm_source=opencli&utm_medium=sponsor&ref=opencli',
    urlZh: 'https://crazyrouter.com/zh?utm_source=opencli&utm_medium=sponsor&ref=opencli',
    logoDark: '/sponsors/crazyrouter.png',
    logoLight: '/sponsors/crazyrouter.png',
    logoStyle: 'icon',
    shortEn: '600+ AI models · single key · pay-as-you-go',
    shortZh: '一站式 600+ 大模型网关 · 按量计费',
  },
]
