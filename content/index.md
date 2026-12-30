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

/* The Rescue: собственная ролевая площадка */
.lore-roleplay {
  position: relative;
  overflow: hidden;
  margin: 1.7rem 0 2rem;
  padding: 1.6rem 1.75rem 1.5rem;
  color: #fff5e8;
  background:
    radial-gradient(circle at 92% 8%, rgba(255, 183, 92, .20), transparent 36%),
    linear-gradient(135deg, #521220 0%, #34101a 55%, #201118 100%);
  border: 1px solid rgba(224, 170, 96, .58);
  border-radius: 14px;
  box-shadow: 0 14px 32px rgba(15, 4, 8, .26);
}
.lore-roleplay::before {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  width: 5px;
  background: linear-gradient(#f0c477, #b96232);
}
.lore-roleplay-kicker {
  margin-bottom: .5rem;
  color: #efc987;
  font-family: "IBM Plex Mono", ui-monospace, monospace;
  font-size: .72rem;
  font-weight: 600;
  letter-spacing: .16em;
  text-transform: uppercase;
}
.lore-roleplay-title {
  margin: 0 0 .65rem !important;
  color: #fff7eb !important;
  font-family: "Schibsted Grotesk", Georgia, serif;
  font-size: clamp(1.65rem, 4vw, 2.2rem);
  font-weight: 700;
  line-height: 1.13;
}
.lore-roleplay-text {
  max-width: 47rem;
  margin: 0 0 1.15rem;
  color: #f3dfd4;
  font-size: 1rem;
  line-height: 1.65;
}
.lore-roleplay-action {
  display: inline-flex;
  align-items: center;
  gap: .7rem;
  padding: .82rem 1.3rem;
  color: #4b1320 !important;
  background: linear-gradient(180deg, #ffe2a6, #edbd6f);
  border: 1px solid #ffedc4;
  border-radius: 8px;
  box-shadow: 0 5px 16px rgba(0, 0, 0, .28);
  font-family: "Schibsted Grotesk", sans-serif;
  font-size: 1.04rem;
  font-weight: 700;
  text-decoration: none !important;
  transition: transform .18s ease, box-shadow .18s ease, filter .18s ease;
}
.lore-roleplay-action:hover {
  color: #35101a !important;
  filter: brightness(1.06);
  transform: translateY(-2px);
  box-shadow: 0 8px 22px rgba(0, 0, 0, .36);
}
.lore-roleplay-note {
  margin: .85rem 0 0;
  color: #e3c8bd;
  font-size: .83rem;
  line-height: 1.55;
}
@media (max-width: 600px) {
  .lore-roleplay { padding: 1.25rem 1.15rem 1.2rem 1.35rem; border-radius: 11px; }
  .lore-roleplay-action { width: 100%; justify-content: center; text-align: center; }
}
</style>

<div class="lore-roleplay" role="region" aria-label="Ролевая площадка The Rescue">
  <div class="lore-roleplay-kicker">Project «The Rescue» · ролевая площадка</div>
  <h3 class="lore-roleplay-title">Обсуждения теперь можно вести здесь</h3>
  <p class="lore-roleplay-text">567 постов из обсуждений локаций за последние три года уже перенесены. Создавайте новые локации, публикуйте посты и отвечайте конкретным авторам — с компьютера и телефона в одной общей базе.</p>
  <a class="lore-roleplay-action" href="./static/roleplay/"><span>Войти в ролевую The Rescue</span><span aria-hidden="true">→</span></a>
  <p class="lore-roleplay-note">Вход и регистрация по e-mail и паролю. Открывается в браузере компьютера или телефона; можно установить как приложение. Тексты и аккаунты хранятся в защищённой базе сообщества.</p>
</div>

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
