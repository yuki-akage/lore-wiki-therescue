---
title: Главная
---

<style>
.lore-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  font-size: 12px;
  letter-spacing: 1.5px;
  text-transform: uppercase;
  margin-bottom: 15px;
  color: #b89c9c;
}
.lore-tag {
  background: rgba(138, 20, 20, 0.35);
  border: 1px solid rgba(217, 38, 38, 0.4);
  padding: 3px 10px;
  border-radius: 4px;
  color: #f0d8d8;
}
.lore-divider {
  text-align: center;
  color: #d92626;
  margin: 20px 0;
  font-size: 16px;
  letter-spacing: 8px;
}
.lore-menu {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 25px;
}
.lore-btn, .lore-dropdown summary {
  display: block;
  background: linear-gradient(90deg, rgba(90, 11, 11, 0.85) 0%, rgba(35, 6, 6, 0.95) 100%);
  border: 1px solid #8a1c1c;
  border-left: 4px solid #e62e2e;
  border-radius: 5px;
  color: #ffffff !important;
  padding: 13px 20px;
  font-size: 17px;
  font-weight: bold;
  letter-spacing: 1.5px;
  text-transform: uppercase;
  text-decoration: none !important;
  cursor: pointer;
  list-style: none;
  transition: all 0.2s;
}
.lore-btn:hover, .lore-dropdown summary:hover {
  border-color: #ff4d4d;
  background: linear-gradient(90deg, rgba(135, 18, 18, 0.95) 0%, rgba(50, 8, 8, 0.98) 100%);
  padding-left: 26px;
}
.lore-dropdown summary::-webkit-details-marker { display: none; }
.lore-dropdown summary::after { content: " ▸"; float: right; color: #ff4d4d; }
.lore-dropdown[open] summary::after { content: " ▾"; }

.lore-submenu {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 15px;
  background: rgba(15, 4, 4, 0.75);
  border: 1px solid rgba(138, 28, 28, 0.4);
  border-top: none;
}
.lore-sub-link {
  color: #e0cccc !important;
  text-decoration: none !important;
  padding: 6px 10px;
  font-size: 15px;
  border-radius: 4px;
}
.lore-sub-link:hover {
  background: rgba(185, 35, 35, 0.3);
  color: #ffffff !important;
}

/* Ролевая The Rescue: спокойный баннер и заметная кнопка входа */
.lore-roleplay {
  position: relative;
  overflow: hidden;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  margin: 1.8rem 0 1rem;
  padding: 1.05rem 1.25rem 1rem 1.45rem;
  color: #f0e2d6;
  background: linear-gradient(135deg, rgba(64, 22, 31, .88) 0%, rgba(38, 20, 26, .92) 100%);
  border: 1px solid rgba(224, 170, 96, .28);
  border-radius: 11px;
  box-shadow: 0 7px 20px rgba(8, 3, 6, .20);
}
.lore-roleplay::before {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  width: 3px;
  background: linear-gradient(#d5aa6c, #8e4f39);
}
.lore-roleplay-kicker {
  margin-bottom: .32rem;
  color: #d7ab79;
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: .65rem;
  font-weight: 600;
  letter-spacing: .15em;
  text-transform: uppercase;
}
.lore-roleplay-title {
  margin: 0 0 .35rem !important;
  color: #fff1dd !important;
  font-family: "Schibsted Grotesk", Georgia, serif;
  font-size: clamp(1.3rem, 2.7vw, 1.58rem);
  font-weight: 700;
  line-height: 1.16;
}
.lore-roleplay-text {
  max-width: 38rem;
  margin: 0;
  color: #e8d5cc;
  font-size: .9rem;
  line-height: 1.55;
}
.lore-roleplay a.lore-roleplay-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  justify-self: start;
  gap: .7rem;
  margin-top: .95rem;
  padding: 1rem 1.55rem 1rem 1.7rem;
  color: #35131d !important;
  background: linear-gradient(180deg, #ffeab4 0%, #f6c671 56%, #e8aa52 100%);
  border: 1px solid rgba(255, 242, 207, .96);
  border-radius: 10px;
  box-shadow: 0 8px 22px rgba(236, 164, 73, .25), 0 3px 0 #9a602d;
  font-family: "Schibsted Grotesk", "Source Sans Pro", sans-serif;
  font-size: 1.2rem;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: .01em;
  white-space: nowrap;
  text-decoration: none !important;
  text-shadow: 0 1px 0 rgba(255, 255, 255, .30);
  transition: transform .18s ease, box-shadow .18s ease, filter .18s ease;
}
.lore-roleplay a.lore-roleplay-action span[aria-hidden="true"] {
  display: inline-block;
  font-size: 1.28em;
  line-height: 1;
  transition: transform .18s ease;
}
.lore-roleplay a.lore-roleplay-action:hover {
  color: #291018 !important;
  filter: brightness(1.055);
  transform: translateY(-2px);
  box-shadow: 0 11px 26px rgba(236, 164, 73, .33), 0 4px 0 #9a602d;
}
.lore-roleplay a.lore-roleplay-action:hover span[aria-hidden="true"] { transform: translateX(.22rem); }
.lore-roleplay a.lore-roleplay-action:active {
  transform: translateY(1px);
  box-shadow: 0 4px 12px rgba(236, 164, 73, .24), 0 1px 0 #9a602d;
}
.lore-roleplay a.lore-roleplay-action:focus-visible {
  outline: 3px solid #fff2c4;
  outline-offset: 3px;
}
.lore-roleplay-note {
  margin: .72rem 0 0;
  padding-top: .6rem;
  color: #d9c1b8;
  border-top: 1px solid rgba(224, 170, 96, .17);
  font-size: .77rem;
  line-height: 1.5;
}
@media (min-width: 761px) {
  .lore-roleplay {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 1.65rem;
    padding: 1rem 1.35rem .95rem 1.5rem;
  }
  .lore-roleplay-kicker { grid-column: 1; grid-row: 1; }
  .lore-roleplay-title { grid-column: 1; grid-row: 2; }
  .lore-roleplay-text { grid-column: 1; grid-row: 3; }
  .lore-roleplay a.lore-roleplay-action {
    grid-column: 2;
    grid-row: 1 / span 3;
    align-self: center;
    justify-self: end;
    margin: 0;
    padding: 1.05rem 1.65rem 1.05rem 1.8rem;
    font-size: 1.24rem;
  }
  .lore-roleplay-note { grid-column: 1 / -1; grid-row: 4; }
}
@media (max-width: 760px) {
  .lore-roleplay { margin: 1.5rem 0 .9rem; padding: 1rem 1.05rem .95rem 1.25rem; }
  .lore-roleplay a.lore-roleplay-action { width: 100%; margin-top: .9rem; padding: .98rem 1.2rem; font-size: 1.18rem; }
}
</style>

<div class="lore-tags">
  <span>Project «The Rescue»</span>
  <span class="lore-tag">РОЛЕВАЯ ИГРА</span>
  <span class="lore-tag">ФЭНТЕЗИ</span>
  <span class="lore-tag">ВСТУПЛЕНИЕ</span>
</div>

# ДОБРО ПОЖАЛОВАТЬ!

<div class="lore-divider">──── ◆ ────</div>

### ◇ О НАС

* ❖ **название проекта:** Project «The Rescue»
* ❖ **адрес:** [vk.com/club165565078](https://vk.ru/away.php?to=http%3A%2F%2Fvk.com%2Fclub165565078&utf=1)
* ❖ **жанр:** фэнтези
* ❖ **фандом:** ориджинал
* ❖ **рейтинг:** R, NC-17 (допускается NC-21)
* ❖ **тип:** локационный
* ❖ **минимальный размер постов:** 10 полных компьютерных строк

---

<div class="lore-menu">
  <a href="./Правила" class="lore-btn">Правила</a>
  <a href="./Сюжет" class="lore-btn">Сюжет</a>
  <a href="./Регистрация" class="lore-btn">Регистрация</a>
  <a href="./Персонажи" class="lore-btn">Персонажи</a>
  <a href="./Бестиарий" class="lore-btn">Бестиарий</a>
  <a href="./Карта" class="lore-btn">Карта</a>
</div>

<div class="lore-roleplay" role="region" aria-label="Ролевая площадка The Rescue">
  <div class="lore-roleplay-kicker">The Rescue · ролевая площадка</div>
  <h3 class="lore-roleplay-title">Знакомые стены, новые истории</h3>
  <p class="lore-roleplay-text">Прежние разговоры никуда не исчезли: 567 постов за последние три года уже перенесены. Можно снова заглянуть в знакомую таверну, отыскать место, где вы ещё не бывали, или открыть своё. А там и до ответа старому собеседнику недалеко.</p>
  <a class="lore-roleplay-action" href="./static/roleplay/"><span>Войти в игру</span><span aria-hidden="true">→</span></a>
  <p class="lore-roleplay-note">Понадобятся почта и пароль. Заходите с компьютера или телефона: новые записи сразу увидят остальные игроки.</p>
</div>
