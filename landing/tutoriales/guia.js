'use strict';
const links = [...document.querySelectorAll('.lessons a')];
const filter = document.querySelector('select');
const player = document.querySelector('video');
const prev = document.querySelector('#prev');
const next = document.querySelector('#next');
const lesson = document.querySelector('#leccion');
const visible = () => links.filter(link => !link.parentElement.hidden);
function show(link, scroll = false) {
  const file = 'videos/' + link.dataset.file;
  if (player.getAttribute('src') !== file + '.mp4') {
    player.pause();
    player.poster = file + '.jpg';
    player.src = file + '.mp4';
    player.load();
  }
  const title = link.children[1].textContent;
  document.querySelector('h2').textContent = title;
  player.setAttribute('aria-label', title);
  document.querySelector('#tag').textContent = link.parentElement.dataset.role + ' · Video ' + link.dataset.file;
  document.querySelector('#pasos').replaceChildren(...[...link.nextElementSibling.children].map(li => li.cloneNode(true)));
  for (const other of links) {
    if (other === link) other.setAttribute('aria-current', 'true');
    else other.removeAttribute('aria-current');
  }
  const list = visible();
  document.querySelector('#count').textContent = list.length;
  prev.disabled = list[0] === link;
  next.disabled = list.at(-1) === link;
  if (scroll && (matchMedia('(max-width:910px)').matches || lesson.getBoundingClientRect().top < 0)) {
    lesson.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion:reduce)').matches ? 'instant' : 'smooth'});
  }
}
function selectFromURL(scroll) {
  const link = links.find(item => item.hash === location.hash) || links[0];
  if (link.parentElement.hidden) {
    filter.value = '';
    links.forEach(item => {item.parentElement.hidden = false;});
  }
  show(link, scroll);
}
filter.addEventListener('change', () => {
  links.forEach(link => {link.parentElement.hidden = !!filter.value && link.parentElement.dataset.role !== filter.value;});
  const current = visible().find(link => link.hasAttribute('aria-current')) || visible()[0];
  history.replaceState(null,'',current.hash);
  show(current);
});
for (const link of links) link.addEventListener('click', () => {if (location.hash === link.hash) show(link,true);});
function step(delta) {
  const list = visible();
  const target = list[list.findIndex(link => link.hasAttribute('aria-current')) + delta];
  if (target) location.hash = target.hash;
}
prev.addEventListener('click',()=>step(-1));
next.addEventListener('click',()=>step(1));
window.addEventListener('hashchange',()=>selectFromURL(true));
selectFromURL(false);
