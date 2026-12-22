// 대기실 광장 배경 테마 (누구나 모두 쓸 수 있음)
// 그림: img/themes/{id}.webp — 기본 테마는 img/lobby.webp
// 크기는 기본 배경과 같은 비율(1672×941, 가로:세로 ≈ 16:9)로 맞춰야 캐릭터가 걸어다니는 자리가 어긋나지 않아요.
export const DEFAULT_THEME = 'default';
export const THEME_VER = 1; // 그림을 바꾸면 올려서 캐시를 새로 받게 함

export const THEMES = [
  { id: DEFAULT_THEME, label: '기본 광장', src: 'img/lobby.webp?v=1' },
  { id: 'spring', label: '봄' },
  { id: 'summer', label: '여름' },
  { id: 'autumn', label: '가을' },
  { id: 'winter', label: '겨울' },
  { id: 'sea', label: '바다' },
  { id: 'space', label: '우주' },
];

export const themeOf = (id) => THEMES.find((t) => t.id === id) || null;
export const themeImg = (id) => {
  const t = themeOf(id) || themeOf(DEFAULT_THEME);
  return t.src || `img/themes/${t.id}.webp?v=${THEME_VER}`;
};
