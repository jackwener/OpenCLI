export type ColorPalette =
  | 'default'
  | 'dracula'
  | 'nord'
  | 'tokyoNight'
  | 'catppuccin'
  | 'oneDark'
  | 'monokai'
  | 'solarized'
  | 'github'
  | 'gruvbox'
  | 'rosePine'
  | 'warmPaper';

export type AppearanceMode = 'light' | 'dark';

export type PaletteSpec = {
  id: ColorPalette;
  label: string;
  swatchBackground: string;
  swatchSurface: string;
  swatchAccent: string;
  supportsLight: boolean;
  supportsDark: boolean;
};

export const PALETTES: PaletteSpec[] = [
  {
    id: 'default',
    label: 'Default',
    swatchBackground: '#F5F5F7',
    swatchSurface: '#FFFFFF',
    swatchAccent: '#2563EB',
    supportsLight: true,
    supportsDark: true,
  },
  {
    id: 'dracula',
    label: 'Dracula',
    swatchBackground: '#21222C',
    swatchSurface: '#282A36',
    swatchAccent: '#BD93F9',
    supportsLight: false,
    supportsDark: true,
  },
  {
    id: 'nord',
    label: 'Nord',
    swatchBackground: '#272C36',
    swatchSurface: '#2E3440',
    swatchAccent: '#88C0D0',
    supportsLight: false,
    supportsDark: true,
  },
  {
    id: 'tokyoNight',
    label: 'Tokyo Night',
    swatchBackground: '#161721',
    swatchSurface: '#1D202F',
    swatchAccent: '#7AA2F7',
    supportsLight: false,
    supportsDark: true,
  },
  {
    id: 'catppuccin',
    label: 'Catppuccin',
    swatchBackground: '#181825',
    swatchSurface: '#1E1E2E',
    swatchAccent: '#CBA6F7',
    supportsLight: false,
    supportsDark: true,
  },
  {
    id: 'oneDark',
    label: 'One Dark',
    swatchBackground: '#21252B',
    swatchSurface: '#282C34',
    swatchAccent: '#61AFEF',
    supportsLight: false,
    supportsDark: true,
  },
  {
    id: 'monokai',
    label: 'Monokai',
    swatchBackground: '#1F201B',
    swatchSurface: '#272822',
    swatchAccent: '#F92672',
    supportsLight: false,
    supportsDark: true,
  },
  {
    id: 'solarized',
    label: 'Solarized',
    swatchBackground: '#00232C',
    swatchSurface: '#07303B',
    swatchAccent: '#268BD2',
    supportsLight: true,
    supportsDark: true,
  },
  {
    id: 'github',
    label: 'GitHub',
    swatchBackground: '#0D1117',
    swatchSurface: '#151B23',
    swatchAccent: '#4493F8',
    supportsLight: true,
    supportsDark: true,
  },
  {
    id: 'gruvbox',
    label: 'Gruvbox',
    swatchBackground: '#1F1F1F',
    swatchSurface: '#282828',
    swatchAccent: '#FE8019',
    supportsLight: false,
    supportsDark: true,
  },
  {
    id: 'rosePine',
    label: 'Rosé Pine',
    swatchBackground: '#161420',
    swatchSurface: '#1F1D2E',
    swatchAccent: '#EB6F92',
    supportsLight: false,
    supportsDark: true,
  },
  {
    id: 'warmPaper',
    label: 'Warm Paper',
    swatchBackground: '#FAF6EE',
    swatchSurface: '#FFFDF8',
    swatchAccent: '#5E6AD2',
    supportsLight: true,
    supportsDark: false,
  },
];

export const PALETTE_IDS = PALETTES.map((p) => p.id);

export function isColorPalette(value: string | null | undefined): value is ColorPalette {
  return typeof value === 'string' && PALETTE_IDS.includes(value as ColorPalette);
}

export function getPalette(id: ColorPalette): PaletteSpec {
  return PALETTES.find((p) => p.id === id) ?? PALETTES[0];
}

export function snapModeToPalette(id: ColorPalette, mode: AppearanceMode): AppearanceMode {
  const p = getPalette(id);
  if (mode === 'light' && !p.supportsLight) return 'dark';
  if (mode === 'dark' && !p.supportsDark) return 'light';
  return mode;
}
