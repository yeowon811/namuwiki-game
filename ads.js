// 화면 양옆 광고 (카카오 애드핏)
// 애드핏 광고 단위 ID(공개되는 값). 비워 두면 그쪽 자리는 아예 생기지 않음
const AD_UNITS = { left: 'DAN-05aEN9zasIJYaxUm', right: 'DAN-B4H9Vn88p1nSfHsF' };
const AD_WIDTH = 160;
const AD_HEIGHT = 600;
// 애드핏은 등록한 주소에서만 광고를 내보냄
const AD_HOSTS = ['wiki-race.web.app'];
// 광고를 보여 줄 화면. 게임 중(countdown, play)과 결과(results)에는 넣지 않음.
// 닉네임 화면(enter)은 애드핏 운영정책 5.3.1(입력 단계에 광고 노출 금지) 때문에 뺌
const AD_SCREENS = ['home', 'lobby'];
const AD_SCRIPT = 'https://t1.kakaocdn.net/kas/static/ba.min.js';

const wide = matchMedia('(min-width: 960px)'); // style.css의 .ad-side와 같은 값
let current = '';
let mounted = false;

function mount() {
  mounted = true;
  for (const side of ['left', 'right']) {
    if (!AD_UNITS[side]) continue;
    const box = document.createElement('aside');
    box.className = `ad-side ad-${side}`;
    box.setAttribute('aria-label', '광고');
    // 보여 줄 광고가 없으면 자리를 숨김. 콜백 이름은 광고마다 달라야 함
    const onfail = `nrAdFail_${side}`;
    window[onfail] = () => box.remove();
    const ins = document.createElement('ins');
    ins.className = 'kakao_ad_area';
    ins.style.display = 'none';
    ins.dataset.adUnit = AD_UNITS[side];
    ins.dataset.adWidth = AD_WIDTH;
    ins.dataset.adHeight = AD_HEIGHT;
    ins.dataset.adOnfail = onfail;
    const label = document.createElement('small');
    label.textContent = '광고';
    box.append(label, ins);
    document.body.append(box);
  }
  const s = document.createElement('script');
  s.async = true;
  s.src = AD_SCRIPT;
  document.body.append(s);
}

// 화면이 바뀔 때마다 부름. 설명 팝업에 가려진 동안과 좁은 화면에서는 광고를 불러오지 않음
export function updateAds(screen = current) {
  current = screen;
  document.body.classList.toggle('ads-on', AD_SCREENS.includes(screen));
  // 첫 접속이면 화면을 바꾼 바로 다음에 팝업이 열리므로, 그 뒤에 확인
  queueMicrotask(tryMount);
}
function tryMount() {
  if (mounted || !AD_SCREENS.includes(current) || !wide.matches || document.querySelector('#guide-dialog[open]')) return;
  if (!AD_HOSTS.includes(location.hostname) || !(AD_UNITS.left || AD_UNITS.right)) return;
  mount();
}
wide.addEventListener('change', () => updateAds());
