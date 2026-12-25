/* 桌面构建时注入计算器主文档，只提供返回课件目录的入口。 */
(function () {
  'use strict';
  const LINK_ID = 'ef-desktop-return';

  function mount() {
    if (document.getElementById(LINK_ID)) return;
    const link = document.createElement('a');
    link.id = LINK_ID;
    link.className = 'ef-desktop-return';
    link.href = '../index.html';
    link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>';
    link.append('返回课件');
    const header = document.querySelector('.app-header');
    if (header) header.prepend(link);
    else {
      link.classList.add('ef-desktop-return-floating');
      document.body.prepend(link);
    }
    // 计算器在 resize 时重新测量顶栏高度，用于吸顶定位
    window.dispatchEvent(new Event('resize'));
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
}());
