/*
 * Pip & Swap web app: every screen of the Android/iOS apps, in plain JavaScript.
 * The rules live in engine.js; this file is storage, screens and the game loop.
 */
(function () {
  'use strict';

  const E = window.PipAndSwapEngine;
  const { SUITS, Game, Bot, FruitSwap, MAX_PRICE } = E;
  const root = document.getElementById('app');

  // ---------------------------------------------------------------- storage
  // Mirrors ProfileStore: everything stays in this browser. Passwords are never
  // stored, only a salted PBKDF2 hash. Swap this object for a real backend later.
  const store = (function () {
    const KEY = 'pipandswap';
    const OLD_KEY = 'giggie'; // the game's first name; keep reading saves made under it
    let mem = { users: {}, session: null, kidsStars: 0, kidsStickers: [], guest: {} };
    try {
      const raw = localStorage.getItem(KEY) || localStorage.getItem(OLD_KEY);
      if (raw) mem = Object.assign(mem, JSON.parse(raw));
    } catch (e) { /* storage unavailable: keep everything in memory */ }
    const save = () => {
      try { localStorage.setItem(KEY, JSON.stringify(mem)); } catch (e) { /* ignore */ }
    };
    const b64 = (bytes) => btoa(String.fromCharCode.apply(null, bytes));
    const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    async function hash(password, salt) {
      if (!window.crypto || !crypto.subtle) throw new Error('no-crypto');
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
      const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
      return b64(new Uint8Array(bits));
    }
    // Play coins and prizes belong to the signed-in account, or to this browser for guests.
    const wallet = () => {
      const w = (mem.session && mem.users[mem.session]) || mem.guest;
      if (!w.coins) w.coins = 0;
      if (!w.owned) w.owned = [];
      if (!w.stall) w.stall = 'gold';
      if (!w.hat) w.hat = '';
      return w;
    };
    const NO_CRYPTO = 'Accounts need a secure (https) page. You can still play as a guest.';
    return {
      current() {
        const u = mem.session && mem.users[mem.session];
        if (!u) return null;
        return { name: u.name, email: mem.session, games: u.games || 0, wins: u.wins || 0, totalNet: u.totalNet || 0, bestNet: u.bestNet || 0 };
      },
      /** Resolves to null on success, or a message to show the user. */
      async signUp(name, emailRaw, password) {
        const email = emailRaw.trim().toLowerCase();
        if (name.trim().length < 2) return 'Please enter your name';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return 'Please enter a valid email';
        if (password.length < 8) return 'Password needs at least 8 characters';
        if (mem.users[email]) return 'An account with this email already exists';
        try {
          const salt = crypto.getRandomValues(new Uint8Array(16));
          mem.users[email] = { name: name.trim(), salt: b64(salt), hash: await hash(password, salt) };
        } catch (e) { return NO_CRYPTO; }
        mem.session = email;
        save();
        return null;
      },
      async signIn(emailRaw, password) {
        const email = emailRaw.trim().toLowerCase();
        const u = mem.users[email];
        if (!u) return 'Email or password is incorrect';
        try {
          if ((await hash(password, unb64(u.salt))) !== u.hash) return 'Email or password is incorrect';
        } catch (e) { return NO_CRYPTO; }
        mem.session = email;
        save();
        return null;
      },
      signOut() { mem.session = null; save(); },
      deleteAccount() {
        if (!mem.session) return;
        delete mem.users[mem.session];
        mem.session = null;
        save();
      },
      recordGame(net, won) {
        const u = mem.session && mem.users[mem.session];
        if (!u) return;
        const games = u.games || 0;
        u.bestNet = games === 0 ? net : Math.max(u.bestNet || 0, net);
        u.games = games + 1;
        u.wins = (u.wins || 0) + (won ? 1 : 0);
        u.totalNet = (u.totalNet || 0) + net;
        save();
      },
      coins: () => wallet().coins,
      addCoins(n) { wallet().coins += n; save(); },
      owns: (id) => wallet().owned.includes(id),
      look: () => ({ stall: wallet().stall, hat: wallet().hat }),
      /** Spend coins on a prize. Returns false when the balance is too low. */
      redeem(item) {
        const w = wallet();
        if (w.owned.includes(item.id)) return true;
        if (w.coins < item.price) return false;
        w.coins -= item.price;
        w.owned.push(item.id);
        save();
        return true;
      },
      use(kind, value) { wallet()[kind] = value; save(); },
      /** True the first time it is called for a given one-off reward. */
      once(flag) {
        const w = wallet();
        if (w[flag]) return false;
        w[flag] = true;
        save();
        return true;
      },
      // Kids Zone keeps no personal data: just stars and stickers in this browser.
      kidsStars: () => mem.kidsStars || 0,
      kidsStickers: () => mem.kidsStickers || [],
      addKidsReward(stars, sticker) {
        if (!mem.kidsStickers.includes(sticker)) mem.kidsStickers.push(sticker);
        mem.kidsStars = (mem.kidsStars || 0) + stars;
        save();
      },
    };
  })();

  // ----------------------------------------------------------------- speech
  const speaker = {
    say(text) {
      try {
        if (!window.speechSynthesis) return;
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.rate = 0.9;
        u.pitch = 1.2;
        speechSynthesis.speak(u);
      } catch (e) { /* no voice available: the text is on screen anyway */ }
    },
    stop() {
      try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    },
  };

  // ------------------------------------------------------------------ state
  const KIDS = ['kidsHome', 'kidsGame', 'kidsStory', 'kidsSong', 'kidsStickers', 'parentGate'];
  const STICKERS = ['🦄', '🚀', '🌈', '🐳', '🦖', '🎈', '🍭', '🐝', '🦋', '🎨', '🏆', '🌟'];
  // cast: 0 Giggi, 1 Momo, 2 Pip, 3 Bubbles
  const STORIES = {
    kidsStory: {
      title: 'The Giggle Market',
      pages: [
        ['Welcome to the Giggle Market! This is Giggi. Giggi loves fruit, and loves to share.', [0]],
        ['Every morning, friends bring baskets of fruit. Momo has strawberries. Pip has oranges. Bubbles has grapes and kiwis.', [1, 2, 3]],
        ['One fruit each day is the secret Giggle Fruit. Nobody knows which one! Giggi only whispers little clues.', [0]],
        ['Friends swap fruit with each other. I will give you my orange for your kiwi! You can say yes, or no thank you.', [2, 3]],
        ['Listen to the clues and think. Which fruit could be the Giggle Fruit? Try to collect lots of it!', [0, 1]],
        ['When the bell rings, the Giggle Fruit is revealed, and everybody giggles! Swapping is fun when everyone is happy. Ready to play?', [0, 1, 2, 3]],
      ],
    },
    kidsSong: {
      title: 'The Swap Song',
      pages: [
        ['Swap, swap, swap with me, one for you and one for me!', [0, 1]],
        ['Strawberry red and orange bright, trade them left and trade them right!', [1, 2]],
        ['Grapes go pop and kiwis roll, filling up my basket bowl!', [3, 0]],
        ['Share a smile and shout hooray, Giggle Fruit will save the day!', [0, 1, 2, 3]],
      ],
    },
  };

  // Prizes are looks only. Coins are play coins with no cash value.
  const WIN_COINS = 10;
  const PRACTICE_COINS = 5;
  const PRIZES = [
    { id: 'hat-party', kind: 'hat', value: 'party', name: 'Party hat', price: 15 },
    { id: 'hat-top', kind: 'hat', value: 'top', name: 'Top hat', price: 40 },
    { id: 'hat-crown', kind: 'hat', value: 'crown', name: 'Crown', price: 80 },
    { id: 'stall-ocean', kind: 'stall', value: 'ocean', name: 'Ocean stall', price: 25 },
    { id: 'stall-sunset', kind: 'stall', value: 'sunset', name: 'Sunset stall', price: 25 },
    { id: 'stall-forest', kind: 'stall', value: 'forest', name: 'Forest stall', price: 25 },
  ];
  const STALL_SWATCH = { gold: ['#12122b', '#ffc53d'], ocean: ['#0d1b33', '#5cc8ff'], sunset: ['#2a1226', '#ff9f6b'], forest: ['#0f2420', '#7be495'] };

  const state = {
    screen: store.current() ? 'home' : 'welcome',
    profile: store.current(),
    guest: false,
    roundSeconds: 240,
    game: null,
    bots: [],
    timer: null,
    message: '',
    selected: 0,
    price: 5,
    confirmDelete: false,
    page: 0,
    swap: null,
    sticker: '',
    gate: null,
    tut: null, // { step } while the guided practice round is running
    earned: 0, // coins won in the round just finished
  };

  // --------------------------------------------------------- practice round
  // A scripted round on the real engine: fixed hands, no clock, one move at a time.
  // Wave is the 12-card suit, so its partner Leaf is the prize.
  const TUT = [
    {
      text: 'Welcome to the night market! <b>You run a stall.</b> You start with <b>300 chips</b> and <b>10 cards</b>. Nova, Rex and Juno run stalls too. This is a practice round: no clock, nothing to lose.',
      next: 'Show me',
    },
    {
      text: 'At closing time one <b>secret prize suit</b> pays 10 chips a card. The clue is in your hand: you hold 5 🌊 Wave, so Wave is probably the biggest suit. The prize is the <b>partner</b> of the biggest suit, and the partner of Wave is 🍃 Leaf. So collect Leaf!',
      next: 'Got it',
      mark: [2, 3],
    },
    {
      enter: (g) => g.offer(3, 3, 6),
      text: 'Juno is selling a 🍃 Leaf for 6. It should pay 10 at closing, so that is a bargain. Press <b>Buy · 6</b>.',
      allow: 'buy:3',
    },
    {
      enter: () => { state.selected = 2; state.price = 4; },
      text: 'One more Leaf for you. Now sell what you do not need. 🌊 Wave probably pays nothing, so put one up for sale: press <b>I\'ll sell for 4</b>.',
      allow: 'offer',
      after: (g) => g.buy(2, 2),
    },
    {
      enter: () => { state.selected = 3; state.price = 5; },
      text: 'Rex bought your Wave: 4 chips for a card worth nothing. Now name your own buying price. Press <b>I\'ll pay 5</b> for a 🍃 Leaf and see who bites.',
      allow: 'bid',
      after: (g) => g.sell(1, 3),
    },
    {
      enter: (g) => g.bid(2, 3, 7),
      text: 'Nova sold you a Leaf, so you hold 4. Now Rex wants one and will pay 7. Tempting! But Leaf should pay 10, and whoever holds the most prize cards wins the rest of the pot. Sometimes the best trade is no trade.',
      next: 'Keep my Leaf',
    },
    {
      enter: (g) => g.settle(),
      text: 'Closing bell! 🍃 Leaf was the prize. Your 4 Leaf paid 40 chips, and you held the most, so the rest of the pot is yours too. That is the whole game: <b>guess the prize suit, buy it cheap, sell the rest.</b>',
    },
  ];

  function startTutorial() {
    stopRound();
    const g = new Game(['You', 'Nova', 'Rex', 'Juno'], 240);
    g.goal = 3;
    g.deckCounts = [8, 10, 12, 10];
    [[1, 2, 5, 2], [3, 3, 2, 2], [2, 3, 3, 2], [2, 2, 2, 4]].forEach((hand, i) => { g.players[i].hand = hand; });
    state.game = g;
    state.bots = [];
    state.tut = { step: 0 };
    state.earned = 0;
    state.selected = 3;
    state.price = 5;
    state.message = '';
    state.screen = 'game';
    render();
    window.scrollTo(0, 0);
  }

  function tutAdvance() {
    const g = state.game;
    const cur = TUT[state.tut.step];
    if (cur.after) cur.after(g);
    state.tut.step++;
    const next = TUT[state.tut.step];
    if (next.enter) next.enter(g);
    if (g.finished && store.once('practiceReward')) {
      state.earned = PRACTICE_COINS;
      store.addCoins(PRACTICE_COINS);
    }
    state.message = '';
    render();
    window.scrollTo(0, 0);
  }

  const tutStep = () => (state.tut ? TUT[state.tut.step] : null);
  const glow = (action) => (state.tut && tutStep().allow === action ? ' glow' : '');

  // ---------------------------------------------------------------- helpers
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const signed = (n) => (n > 0 ? '+' + n : String(n));
  const who = (i) => (i === 0 ? 'You' : state.game.players[i].name);
  const clock = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');

  const CAST_COLORS = ['#FFD23F', '#FF8FB1', '#5CC8FF', '#7BE495'];
  const CAST_NAMES = ['Giggi', 'Momo', 'Pip', 'Bubbles'];
  /** Pip & Swap's original characters, drawn in code. who: 0 round ears, 1 long, 2 pointy, 3 antenna. */
  const HATS = {
    party: '<path d="M39 23 50 -2 61 23Z" fill="#FF6B8B"/><path d="M43.5 13 56.5 13M41 19 59 19" stroke="#fff" stroke-width="2.5"/><circle cx="50" cy="-2" r="4" fill="#FFC53D"/>',
    top: '<rect x="38" y="0" width="24" height="20" rx="2" fill="#2B2B4A"/><rect x="38" y="13" width="24" height="5" fill="#FF6B8B"/><rect x="31" y="19" width="38" height="5" rx="2.5" fill="#2B2B4A"/>',
    crown: '<path d="M35 23V5l8 8 7-11 7 11 8-8v18Z" fill="#FFC53D" stroke="#E0A100" stroke-width="1.5" stroke-linejoin="round"/><circle cx="50" cy="16" r="2.5" fill="#FF6B8B"/>',
  };
  const coin = (size = 18) => `<svg class="coin" width="${size}" height="${size}" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="#FFC53D" stroke="#E0A100" stroke-width="2"/><circle cx="10" cy="10" r="4.5" fill="none" stroke="#E0A100" stroke-width="1.5"/></svg>`;
  const coins = (n) => `<span class="coins">${coin()}<span class="num">${n}</span></span>`;

  // Pip wears the hat that is in use; pass `hat` to preview another one ('' for none).
  function mascot(whoIdx, size, hat) {
    if (hat === undefined) hat = whoIdx === 2 ? store.look().hat : '';
    const c = CAST_COLORS[whoIdx];
    const ink = '#2B2B4A';
    const ears = [
      `<circle cx="22" cy="24" r="13" fill="${c}"/><circle cx="78" cy="24" r="13" fill="${c}"/>`,
      `<ellipse cx="32" cy="21" rx="8" ry="21" fill="${c}"/><ellipse cx="68" cy="21" rx="8" ry="21" fill="${c}"/>`,
      `<path d="M16 40 24 6 44 26Z" fill="${c}"/><path d="M84 40 76 6 56 26Z" fill="${c}"/>`,
      `<path d="M50 22V7" stroke="${ink}" stroke-width="3"/><circle cx="50" cy="7" r="7" fill="${c}"/>`,
    ][whoIdx];
    return `<svg class="mascot" style="--hop:${520 + whoIdx * 60}ms;--blink:${3200 + whoIdx * 400}ms" width="${size}" height="${size}" viewBox="0 0 100 100" role="img" aria-label="${CAST_NAMES[whoIdx]}">
      ${ears}
      <circle cx="50" cy="58" r="40" fill="${c}"/>
      <ellipse cx="50" cy="78" rx="20" ry="14" fill="#fff" opacity=".35"/>
      <g class="eyes"><circle cx="36" cy="50" r="8.5" fill="#fff"/><circle cx="64" cy="50" r="8.5" fill="#fff"/><circle cx="36" cy="51" r="4.5" fill="${ink}"/><circle cx="64" cy="51" r="4.5" fill="${ink}"/></g>
      <circle cx="24" cy="63" r="5" fill="#FF8FA3" opacity=".6"/><circle cx="76" cy="63" r="5" fill="#FF8FA3" opacity=".6"/>
      <path d="M59.4 65.4A10 7 0 0 1 40.6 65.4" fill="none" stroke="${ink}" stroke-width="3" stroke-linecap="round"/>
      ${HATS[hat] || ''}
    </svg>`;
  }

  const btn = (label, action, cls = '', attrs = '') =>
    `<button type="button" class="btn ${cls}" data-action="${action}" ${attrs}>${label}</button>`;
  const back = (label = '‹ Back') => `<button type="button" class="link" data-action="back">${label}</button>`;

  // ---------------------------------------------------------------- screens
  const views = {
    welcome: () => `
      <div class="spacer"></div>
      <div class="cast">${mascot(1, 64)}${mascot(2, 110)}${mascot(0, 64)}</div>
      <div class="stack center" style="gap:4px">
        <div class="logo">Pip &amp; Swap</div>
        <p class="dim">The fast, friendly trading card game</p>
      </div>
      <div class="stack gap-lg">
        ${btn('Sign in', 'go:signIn')}
        ${btn('Create account', 'go:signUp', 'mint')}
        ${btn('Play as guest', 'guest', 'quiet')}
      </div>
      <div class="stack gap-lg center">
        ${btn('🎈 Kids Zone', 'go:kidsHome', 'rose')}
        <p class="dim small">Kids Zone needs no account and collects no data.</p>
        <p class="small"><a class="text-link" href="privacy.html">Privacy policy</a></p>
      </div>
      <div class="spacer"></div>`,

    signIn: () => `
      ${back()}
      <h1>Welcome back</h1>
      <form class="stack" data-form="signIn" novalidate>
        <div class="field"><label for="si-email">Email</label><input id="si-email" type="email" autocomplete="username" inputmode="email"></div>
        <div class="field"><label for="si-password">Password (8+ characters)</label><input id="si-password" type="password" autocomplete="current-password"></div>
        <p class="error" id="form-error" role="alert"></p>
        <button class="btn" type="submit">Sign in</button>
        <p class="dim small">Accounts in this version live only in this browser. <a class="text-link" href="privacy.html">Privacy policy</a></p>
      </form>`,

    signUp: () => `
      ${back()}
      <h1>Create your account</h1>
      <form class="stack" data-form="signUp" novalidate>
        <div class="field"><label for="su-name">Name</label><input id="su-name" type="text" autocomplete="nickname"></div>
        <div class="field"><label for="su-email">Email</label><input id="su-email" type="email" autocomplete="username" inputmode="email"></div>
        <div class="field"><label for="su-password">Password (8+ characters)</label><input id="su-password" type="password" autocomplete="new-password"></div>
        <label class="check" for="su-adult"><input id="su-adult" type="checkbox"> I am 13 or older</label>
        <p class="error" id="form-error" role="alert"></p>
        <button class="btn mint" type="submit">Create account</button>
        <p class="dim small">Your account is saved only in this browser. Nothing is sent to a server. <a class="text-link" href="privacy.html">Privacy policy</a></p>
      </form>`,

    home: () => `
      <div class="row">
        ${mascot(2, 72)}
        <div><h1>Hi, ${esc(state.profile ? state.profile.name : 'Guest')}!</h1><p class="dim">Your market stall is ready. Buy low, sell high.</p></div>
        <span class="spacer"></span>
        <span class="pill accent" aria-label="${store.coins()} coins">${coins(store.coins())}</span>
      </div>
      <div class="stack gap-lg">
        ${btn('🎓&nbsp; Practice round · learn in 1 minute', 'tutorial', 'white')}
        ${btn('▶&nbsp; Play · 4 minutes', 'play:240')}
        ${btn('⚡&nbsp; Quick game · 2 minutes', 'play:120', 'mint')}
        ${btn('🎁&nbsp; Prize stall · spend your coins', 'go:shop', 'quiet')}
        ${btn('How to play', 'go:howTo', 'quiet')}
        ${btn('Profile &amp; stats', 'go:profile', 'quiet')}
      </div>
      <div class="gap-lg">${btn('🎈 Kids Zone', 'go:kidsHome', 'rose')}</div>`,

    howTo: () => {
      const steps = [
        ['Who you are', 'You run a stall at the night market, next to three other traders: Nova, Rex and Juno. Everyone starts with 10 cards and 300 chips, after putting 50 chips each into a prize pot of 200.'],
        ['The cards', '40 cards in four suits: 🔥 Ember, ☀️ Sun, 🌊 Wave and 🍃 Leaf. One suit has 12 cards, one has 8 and two have 10. Nobody knows which is which.'],
        ['The secret prize suit', 'Ember and Sun are partners; Wave and Leaf are partners. The prize suit is the partner of the 12-card suit. So if Wave is the big suit, Leaf is the prize.'],
        ['Buying and selling', "Like haggling at a market. Say what you would pay for a card, or what you would sell one for, and wait for someone to agree. Or press Buy or Sell to take another trader's price straight away. Every deal wipes all the prices off the board."],
        ['Closing time', 'When the clock runs out the prize suit is revealed. Each prize card pays 10 chips from the pot. Whoever holds the most prize cards wins the rest of the pot. All other cards pay nothing.'],
        ['Coins and prizes', `Win a real round and you earn ${WIN_COINS} coins, plus 1 more for every 10 chips of profit. Spend them at the prize stall on hats for Pip and new colours for your stall. They are play coins: no cash value.`],
        ['Tip', 'Count your cards. A suit you hold lots of is probably the big one, which makes its partner the likely prize. And watch what the others are keen to buy!'],
      ];
      return `${back()}<h1>How to play</h1>${btn('🎓&nbsp; Try a practice round', 'tutorial', 'white')}${steps.map(([t, b]) => `<section class="panel"><h3>${t}</h3><p>${b}</p></section>`).join('')}`;
    },

    profile: () => {
      const p = state.profile;
      const stat = (label, value) => `<div class="panel stat grow"><div class="label">${label}</div><div class="value num">${value}</div></div>`;
      const body = !p
        ? `<p class="dim">You are playing as a guest. Create an account to keep your stats.</p>${btn('Back to welcome', 'signOut')}`
        : `<div><p style="font-size:22px;font-weight:800;color:var(--accent)">${esc(p.name)}</p><p class="dim">${esc(p.email)}</p></div>
           <div class="row">${stat('Games', p.games)}${stat('Wins', p.wins)}</div>
           <div class="row">${stat('Total chips', signed(p.totalNet))}${stat('Best game', p.games === 0 ? '–' : signed(p.bestNet))}</div>
           <div class="row">${stat('Coins', store.coins())}${stat('Prizes', PRIZES.filter((x) => store.owns(x.id)).length + ' of ' + PRIZES.length)}</div>
           <div class="gap-lg">${btn('Sign out', 'signOut', 'quiet')}</div>
           <button type="button" class="link danger center-self" data-action="askDelete">Delete my account</button>`;
      const dialog = !state.confirmDelete ? '' : `
        <div class="scrim"><div class="dialog" role="alertdialog" aria-labelledby="del-title">
          <h2 id="del-title">Delete account?</h2>
          <p class="dim">Your account and stats will be removed from this browser. This cannot be undone.</p>
          ${btn('Delete', 'delete', 'rose')}${btn('Cancel', 'cancelDelete', 'quiet')}
        </div></div>`;
      return `${back()}<h1>Profile</h1>${body}<p class="small"><a class="text-link" href="privacy.html">Privacy policy</a></p>${dialog}`;
    },

    game: () => {
      const g = state.game;
      const me = g.players[0];
      const tut = state.tut;
      const late = !tut && !g.finished && g.secondsLeft <= 30;
      const coach = !tut ? '' : `
        <div class="coach" data-region="coach">
          ${mascot(2, 52)}
          <div class="stack grow" style="gap:8px">
            <p>${tutStep().text}</p>
            ${tutStep().next ? `<button type="button" class="btn mint" id="tut-next" data-action="tutNext">${tutStep().next}</button>` : ''}
          </div>
        </div>`;
      const head = `
        <div class="pills">
          <span class="pills" data-region="head">
            ${tut ? '<span class="pill accent">🎓 Practice</span>' : `<span class="pill ${late ? 'late' : 'accent'}" aria-label="Time left">⏱ ${clock(g.secondsLeft)}</span>`}
            <span class="pill mint">Your chips ${me.chips}</span>
            <span class="pill dim">Prize pot ${g.pot}</span>
          </span>
          <span class="spacer"></span>
          <button type="button" class="close" data-action="back" aria-label="Leave round">✕</button>
        </div>
        <div class="clock-bar ${late ? 'late' : ''}" data-region="bar"><i style="width:${tut ? 100 : (100 * g.secondsLeft) / g.roundSeconds}%"></i></div>
        <div class="rivals" data-region="rivals">${g.players.slice(1).map((p) =>
          `<div class="rival"><b>${esc(p.name)}</b><span>${p.chips} chips</span><span>${g.cardCount(p.id)} cards</span></div>`).join('')}</div>`;
      if (g.finished) return head + coach + results();
      const hint = tut ? '' : '<p class="dim small hint">You run a market stall. One secret prize suit pays 10 chips a card at closing, and the most prize cards wins the rest of the pot.</p>';
      const marked = (tut && tutStep().mark) || [];

      const markets = SUITS.map((s) => {
        const i = s.id;
        const bid = g.bids[i];
        const offer = g.offers[i];
        const held = me.hand[i];
        const last = g.lastPrice(i);
        const canSell = bid && bid.player !== 0 && held > 0;
        const canBuy = offer && offer.player !== 0;
        return `<div class="market ${s.key} ${i === state.selected ? 'selected' : ''} ${marked.includes(i) ? 'marked' : ''}" data-region="m${i}">
          <button type="button" class="suit-pick" id="pick${i}" data-action="select:${i}" aria-pressed="${i === state.selected}">
            <span class="name">${s.emoji} ${s.label}</span>
            <span class="held">You hold ${held}${last === null ? '' : ` <span class="dim">· last ${last}</span>`}</span>
            <span class="pips" aria-hidden="true">${'<i></i>'.repeat(held)}</span>
          </button>
          <button type="button" class="quote sell ${bid && bid.player === 0 ? 'mine' : ''}${glow('sell:' + i)}" id="sell${i}" data-action="sell:${i}" ${canSell ? '' : 'disabled'}>
            <b>${bid ? (bid.player === 0 ? 'You pay ' : 'Sell · ') + bid.price : 'No buyer'}</b>${bid ? `<span>${bid.player === 0 ? 'waiting for a seller' : esc(who(bid.player)) + ' is buying'}</span>` : ''}
          </button>
          <button type="button" class="quote buy ${offer && offer.player === 0 ? 'mine' : ''}${glow('buy:' + i)}" id="buy${i}" data-action="buy:${i}" ${canBuy ? '' : 'disabled'}>
            <b>${offer ? (offer.player === 0 ? 'You sell at ' : 'Buy · ') + offer.price : 'No seller'}</b>${offer ? `<span>${offer.player === 0 ? 'waiting for a buyer' : esc(who(offer.player)) + ' is selling'}</span>` : ''}
          </button>
        </div>`;
      }).join('');

      const sel = SUITS[state.selected];
      const ticket = `
        <div class="ticket" data-region="ticket">
          <div class="row">
            <span class="title grow">Name your price for ${sel.emoji} ${sel.label}</span>
            <button type="button" class="step" id="minus" data-action="price:-1" aria-label="Lower price">−</button>
            <span class="price" aria-live="off">${state.price}</span>
            <button type="button" class="step" id="plus" data-action="price:1" aria-label="Raise price">+</button>
          </div>
          <div class="row">
            ${btn("I'll pay " + state.price, 'bid', 'mint grow' + glow('bid'), 'id="bid"')}
            ${btn("I'll sell for " + state.price, 'offer', 'rose grow' + glow('offer'), 'id="offer"')}
          </div>
          <button type="button" class="link center-self" id="cancel" data-action="cancel">Take back my prices</button>
        </div>`;

      const tape = g.trades.slice(-5).reverse().map((t) =>
        `<li>${esc(who(t.buyer))} bought ${SUITS[t.suit].emoji} from ${esc(who(t.seller))} at <span class="p">${t.price}</span></li>`).join('');

      return `${head}${hint}${coach}
        <div class="game-grid">
          <div class="stack" style="gap:8px">${markets}</div>
          <div class="stack">
            ${ticket}
            <p class="message" data-region="msg" role="status">${esc(state.message)}</p>
            <div class="stack" style="gap:6px" data-region="tape">
              <p class="dim" style="font-size:13px">Latest deals</p>
              <ul class="tape">${tape || '<li class="dim" style="font-weight:500">No deals yet.</li>'}</ul>
            </div>
          </div>
        </div>`;
    },

    shop: () => {
      const balance = store.coins();
      const look = store.look();
      const card = (item) => {
        const owned = store.owns(item.id);
        const inUse = look[item.kind] === item.value;
        const preview = item.kind === 'hat'
          ? mascot(2, 56, item.value)
          : `<span class="swatch" style="background:${STALL_SWATCH[item.value][0]}"><i style="background:${STALL_SWATCH[item.value][1]}"></i></span>`;
        let action;
        if (!owned) {
          action = balance >= item.price
            ? `<button type="button" class="btn mint small-btn" data-action="redeem:${item.id}">Get it</button>`
            : `<span class="dim small">Need ${item.price - balance} more</span>`;
        } else if (inUse) {
          action = item.kind === 'hat'
            ? `<button type="button" class="btn quiet small-btn" data-action="use:hat:">Take off</button>`
            : '<span class="pill mint">In use</span>';
        } else {
          action = `<button type="button" class="btn small-btn" data-action="use:${item.kind}:${item.value}">Use</button>`;
        }
        return `<div class="prize">${preview}<div class="grow"><b>${item.name}</b><div class="dim small">${owned ? 'Yours' : `${coins(item.price)}`}</div></div>${action}</div>`;
      };
      const section = (title, kind, extra = '') => `<h2 class="section">${title}</h2>${extra}${PRIZES.filter((x) => x.kind === kind).map(card).join('')}`;
      const classic = `<div class="prize"><span class="swatch" style="background:${STALL_SWATCH.gold[0]}"><i style="background:${STALL_SWATCH.gold[1]}"></i></span><div class="grow"><b>Golden stall</b><div class="dim small">Yours</div></div>${
        look.stall === 'gold' ? '<span class="pill mint">In use</span>' : '<button type="button" class="btn small-btn" data-action="use:stall:gold">Use</button>'}</div>`;
      return `
        ${back()}
        <div class="row"><h1 class="grow">Prize stall</h1><span class="pill accent" aria-label="${balance} coins">${coins(balance)}</span></div>
        <p class="dim">Win a round to earn coins, then swap them for prizes here.</p>
        ${section('Hats for Pip', 'hat')}
        ${section('Stall colours', 'stall', classic)}
        <p class="dim small">Coins are play coins. They have no cash value and can only be spent in this game.</p>`;
    },

    kidsHome: () => `
      <div class="cast">${mascot(1, 60)}${mascot(0, 100)}${mascot(2, 60)}${mascot(3, 60)}</div>
      <h1 class="kids-title">Giggle Market</h1>
      <p class="kids-strong" style="text-align:center">⭐ ${store.kidsStars()} stars</p>
      ${btn('🍓&nbsp; Fruit Swap game', 'go:kidsGame', 'k-pink')}
      ${btn('📖&nbsp; Story time', 'go:kidsStory', 'k-violet')}
      ${btn('🎵&nbsp; The Swap Song', 'go:kidsSong', 'k-teal')}
      ${btn('🌟&nbsp; My stickers', 'go:kidsStickers', 'k-orange')}
      <button type="button" class="link center-self gap-lg" data-action="go:parentGate" style="font-size:16px">🔒 Grown-ups</button>`,

    kidsStory: () => storyView('kidsStory'),
    kidsSong: () => storyView('kidsSong'),

    kidsGame: () => {
      const g = state.swap;
      const F = FruitSwap.FRUITS;
      const o = g.offer;
      const offer = g.finished || !o ? '' : `
        <div class="swap-card">
          ${mascot(o.friend + 1, 96)}
          <p style="font-size:18px;font-weight:800">${FruitSwap.FRIENDS[o.friend]} says: swap with me?</p>
          <div class="swap-pair">
            <div><div class="fruit">${F[o.give]}</div>you get</div>
            <div class="arrow" aria-hidden="true">⇄</div>
            <div><div class="fruit">${F[o.want]}</div>you give</div>
          </div>
          <div class="row" style="width:100%">${btn('👍 Swap!', 'swap:yes', 'k-teal grow')}${btn('No thanks', 'swap:no', 'white grow')}</div>
        </div>`;
      const done = !g.finished ? '' : `
        <div class="stack center">
          <div class="stars" aria-label="${g.stars} of 3 stars">${[0, 1, 2].map((i) => `<span class="${i < g.stars ? 'on' : ''}">${i < g.stars ? '⭐' : '☆'}</span>`).join('')}</div>
          <p style="font-size:24px;font-weight:900">The Giggle Fruit was ${F[g.giggle]}!</p>
          <p style="font-size:18px;font-weight:800">You collected ${g.giggleCount}. New sticker: ${state.sticker}</p>
          ${btn('Play again', 'swapAgain', 'k-pink')}
        </div>`;
      return `
        <div class="row">${back()}<span class="spacer"></span>${g.finished ? '' : `<b>Swap ${g.turn + 1} of ${FruitSwap.TURNS}</b>`}</div>
        <div class="bubble clue">${mascot(0, 64)}<span>${clueText()}</span></div>
        ${offer}${done}
        <p style="font-weight:800;text-align:center">Your basket</p>
        <div class="bubble basket">${g.basket.slice().sort().map((f) => `<span>${F[f]}</span>`).join('')}</div>`;
    },

    kidsStickers: () => {
      const owned = store.kidsStickers();
      return `
        ${back()}
        <h1 class="kids-title">My stickers</h1>
        <p class="kids-strong" style="text-align:center">⭐ ${store.kidsStars()} stars</p>
        <div class="stickers">${STICKERS.map((s) => `<div class="sticker ${owned.includes(s) ? 'owned' : ''}">${owned.includes(s) ? s : '?'}</div>`).join('')}</div>
        <p style="text-align:center">Play Fruit Swap to win more!</p>`;
    },

    parentGate: () => `
      <div class="spacer"></div>
      <h1 class="kids-title">Grown-ups only</h1>
      <form class="stack center" data-form="gate" novalidate>
        <label for="gate-answer" style="font-size:18px">To leave Kids Zone, please answer:</label>
        <p class="gate-sum">${state.gate.a} × ${state.gate.b} = ?</p>
        <input class="gate-input" id="gate-answer" inputmode="numeric" maxlength="3" autocomplete="off">
        <p class="kids-error" id="form-error" role="alert"></p>
        <button class="btn k-violet" type="submit">Continue</button>
        ${btn('Back to Kids Zone', 'go:kidsHome', 'white')}
      </form>
      <div class="spacer"></div>`,
  };

  function results() {
    const g = state.game;
    const goal = SUITS[g.goal];
    const mine = g.payouts[0];
    const best = Math.max(...g.payouts.map((p) => p.net));
    const rows = g.payouts.slice().sort((a, b) => b.net - a.net).map((p) => `
      <div class="payout ${p.player === 0 ? 'me' : ''}">
        <div class="grow"><b>${esc(who(p.player))}</b><div class="dim small">${p.goalCards} prize cards · ${p.cardPay} chips${p.bonus ? ` + ${p.bonus} from the pot` : ''}</div></div>
        <span class="net ${p.net >= 0 ? 'pos' : 'neg'}">${signed(p.net)}</span>
      </div>`).join('');
    return `
      <div class="stack" data-region="results" style="max-width:480px;width:100%;margin:0 auto">
        <p class="result-title">${mine.net === best ? '🏆 You won the round!' : 'Round over'}</p>
        <p class="goal-line" style="color:var(--${goal.key})">The secret prize suit was ${goal.emoji} ${goal.label}</p>
        <p class="dim">${SUITS[goal.partner].emoji} ${SUITS[goal.partner].label} had 12 cards, so its partner ${goal.label} was the prize.</p>
        <p class="dim num">Cards in play: ${SUITS.map((s) => `${s.emoji} ${g.deckCounts[s.id]}`).join(' &nbsp; ')}</p>
        ${rows}
        <p class="earned">${state.earned
          ? `${coin(22)} You earned <b>${state.earned} coins</b>${state.tut ? ' for finishing practice' : ''}. Spend them at the prize stall.`
          : state.tut ? 'Win a real round to earn coins for the prize stall.' : 'No coins this time. Win a round to earn some.'}</p>
        ${btn(state.tut ? 'Play a real round' : 'Play again', 'again')}${btn('Home', 'back', 'quiet')}
      </div>`;
  }

  function storyView(key) {
    const story = STORIES[key];
    const [text, cast] = story.pages[state.page];
    const last = state.page === story.pages.length - 1;
    return `
      ${back()}
      <h1 class="kids-title">${story.title}</h1>
      <div class="spacer"></div>
      <div class="cast" style="gap:6px">${cast.map((c) => mascot(c, cast.length > 2 ? 76 : 120)).join('')}</div>
      <p class="bubble story">${text}</p>
      <div class="spacer"></div>
      <p style="text-align:center">${state.page + 1} / ${story.pages.length}</p>
      <div class="row">
        ${btn('◀', 'page:-1', 'white grow', `aria-label="Previous page" ${state.page === 0 ? 'disabled' : ''}`)}
        ${btn('🔊', 'speak', 'k-orange grow', 'aria-label="Read aloud"')}
        ${last ? btn('Done', 'back', 'k-teal grow') : btn('▶', 'page:1', 'k-violet grow', 'aria-label="Next page"')}
      </div>`;
  }

  function clueText() {
    const g = state.swap;
    const N = FruitSwap.NAMES;
    return `Psst! The Giggle Fruit is not the ${N[g.clues[0]]}${g.cluesShown > 1 ? `, and not the ${N[g.clues[1]]}` : ''}!`;
  }

  // ----------------------------------------------------------------- render
  // The live round redraws every second. Replacing the whole screen would swallow
  // a click that lands mid-redraw, so only the regions whose markup changed are swapped.
  function render() {
    const kids = KIDS.includes(state.screen);
    document.body.classList.toggle('kids', kids);
    document.body.dataset.stall = store.look().stall;
    root.className = 'app' + (state.screen === 'game' ? ' wide' : '') + (state.screen === 'game' && state.tut && !state.game.finished ? ' tut' : '') + (kids || state.screen === 'welcome' ? ' centered' : '');
    const html = views[state.screen]();
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const next = Array.from(tpl.content.querySelectorAll('[data-region]'));
    const prev = Array.from(root.querySelectorAll('[data-region]'));
    const sameShape = next.length > 0 && next.length === prev.length && next.every((n, i) => n.dataset.region === prev[i].dataset.region);
    if (!sameShape) {
      root.replaceChildren(tpl.content);
      return;
    }
    next.forEach((n, i) => {
      const old = prev[i];
      if (old.outerHTML === n.outerHTML) return;
      const active = document.activeElement;
      const focusId = active && old.contains(active) ? active.id : '';
      old.replaceWith(n);
      if (focusId) {
        const el = document.getElementById(focusId);
        if (el && !el.disabled) el.focus();
      }
    });
  }

  // ------------------------------------------------------------- navigation
  function stopRound() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  function go(screen) {
    stopRound();
    speaker.stop();
    state.tut = null;
    state.screen = screen;
    state.confirmDelete = false;
    state.page = 0;
    if (screen === 'kidsGame') newSwap();
    if (screen === 'parentGate') state.gate = { a: 6 + Math.floor(Math.random() * 4), b: 6 + Math.floor(Math.random() * 4) };
    render();
    window.scrollTo(0, 0);
    if (screen === 'kidsStory' || screen === 'kidsSong') speaker.say(STORIES[screen].pages[0][0]);
    if (screen === 'kidsGame') speaker.say(clueText());
    const first = root.querySelector('input');
    if (first && window.matchMedia('(pointer: fine)').matches) first.focus();
  }

  const grownUpRoot = () => (state.profile || state.guest ? 'home' : 'welcome');

  function goBack() {
    const s = state.screen;
    if (s === 'signIn' || s === 'signUp') go('welcome');
    else if (s === 'game' || s === 'howTo' || s === 'profile' || s === 'shop') go('home');
    else if (s === 'kidsHome') go('parentGate');
    else if (KIDS.includes(s)) go('kidsHome');
  }

  // -------------------------------------------------------------- the round
  function startRound() {
    stopRound();
    state.tut = null;
    const name = state.profile ? state.profile.name : 'You';
    state.game = new Game([name, 'Nova', 'Rex', 'Juno'], state.roundSeconds);
    state.bots = [new Bot(1), new Bot(2), new Bot(3)];
    state.message = 'Tap a suit, set a price, then say what you will pay or sell for.';
    state.selected = 0;
    state.price = 5;
    state.earned = 0;
    state.screen = 'game';
    const game = state.game;
    state.timer = setInterval(() => {
      for (const b of state.bots) if (Math.random() < 0.35) b.act(game);
      game.tick();
      if (game.finished) {
        stopRound();
        const me = game.payouts[0];
        const won = me.net === Math.max(...game.payouts.map((p) => p.net));
        store.recordGame(me.net, won);
        state.earned = won ? WIN_COINS + Math.max(0, Math.floor(me.net / 10)) : 0;
        if (state.earned) store.addCoins(state.earned);
        state.profile = store.current();
      }
      render();
    }, 1000);
    render();
    window.scrollTo(0, 0);
  }

  function report(r) {
    if (r.type === 'ok') state.message = 'Your price is up. Waiting for someone to take it.';
    else if (r.type === 'traded') {
      const t = r.trade;
      state.message = `${who(t.buyer)} bought ${SUITS[t.suit].emoji} from ${who(t.seller)} at ${t.price}.`;
    } else state.message = r.reason;
  }

  // -------------------------------------------------------------- Kids Zone
  function newSwap() {
    state.swap = new FruitSwap();
    state.sticker = STICKERS[Math.floor(Math.random() * STICKERS.length)];
    swapFinishedCheck();
  }

  function swapFinishedCheck() {
    const g = state.swap;
    if (!g.finished) return false;
    store.addKidsReward(g.stars, state.sticker);
    speaker.say(`The Giggle Fruit was the ${FruitSwap.NAMES[g.giggle]}! You got ${g.stars} stars!`);
    return true;
  }

  // ----------------------------------------------------------------- events
  root.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-action]');
    if (!el || el.disabled) return;
    const [name, arg] = el.dataset.action.split(':');
    const g = state.game;
    if (state.tut && state.screen === 'game' && !g.finished) {
      // Practice round: only the move the coach asks for (or leaving) does anything.
      const step = tutStep();
      if (name === 'tutNext') return step.next ? tutAdvance() : undefined;
      if (name !== 'back') {
        if (el.dataset.action !== step.allow) return;
        if (name === 'buy') g.buy(0, Number(arg));
        else if (name === 'sell') g.sell(0, Number(arg));
        else if (name === 'bid') g.bid(0, state.selected, state.price);
        else if (name === 'offer') g.offer(0, state.selected, state.price);
        return tutAdvance();
      }
    }
    switch (name) {
      case 'tutorial': return startTutorial();
      case 'redeem': {
        const item = PRIZES.find((x) => x.id === arg);
        if (item && store.redeem(item)) store.use(item.kind, item.value);
        return render();
      }
      case 'use': {
        const [, kind, value] = el.dataset.action.split(':');
        if (kind === 'hat' || kind === 'stall') {
          const item = PRIZES.find((x) => x.kind === kind && x.value === value);
          if (!item || store.owns(item.id)) store.use(kind, item ? value : kind === 'stall' ? 'gold' : '');
        }
        return render();
      }
      case 'go': return go(arg);
      case 'back': return goBack();
      case 'guest': state.guest = true; return go('home');
      case 'play': state.roundSeconds = Number(arg); return startRound();
      case 'again': if (state.tut) state.roundSeconds = 240; return startRound();
      case 'signOut': store.signOut(); state.profile = null; state.guest = false; return go('welcome');
      case 'askDelete': state.confirmDelete = true; render(); root.querySelector('.dialog .btn.quiet').focus(); return;
      case 'cancelDelete': state.confirmDelete = false; return render();
      case 'delete': store.deleteAccount(); state.profile = null; state.guest = false; return go('welcome');

      case 'select': {
        state.selected = Number(arg);
        const last = g.lastPrice(state.selected);
        if (last !== null) state.price = last;
        return render();
      }
      case 'price': state.price = Math.max(1, Math.min(MAX_PRICE, state.price + Number(arg))); return render();
      case 'bid': report(g.bid(0, state.selected, state.price)); return render();
      case 'offer': report(g.offer(0, state.selected, state.price)); return render();
      case 'buy': report(g.buy(0, Number(arg))); return render();
      case 'sell': report(g.sell(0, Number(arg))); return render();
      case 'cancel': g.cancelAll(0); state.message = 'Your prices were taken back.'; return render();

      case 'page': {
        state.page += Number(arg);
        render();
        return speaker.say(STORIES[state.screen].pages[state.page][0]);
      }
      case 'speak': return speaker.say(STORIES[state.screen].pages[state.page][0]);
      case 'swap': {
        const shown = state.swap.cluesShown;
        state.swap.answer(arg === 'yes');
        if (!swapFinishedCheck() && state.swap.cluesShown !== shown) speaker.say(clueText());
        return render();
      }
      case 'swapAgain': newSwap(); render(); return speaker.say(clueText());
    }
  });

  root.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.target.dataset.form;
    const val = (id) => document.getElementById(id).value;
    const fail = (msg) => { const e = document.getElementById('form-error'); if (e) e.textContent = msg; };
    if (form === 'gate') {
      if (Number(val('gate-answer').trim()) === state.gate.a * state.gate.b) go(grownUpRoot());
      else fail('Not quite. Try again.');
      return;
    }
    const submit = ev.target.querySelector('[type=submit]');
    submit.disabled = true;
    fail('');
    let err;
    if (form === 'signIn') err = await store.signIn(val('si-email'), val('si-password'));
    else if (!document.getElementById('su-adult').checked) err = 'Accounts are for ages 13+. Younger players can use Kids Zone.';
    else err = await store.signUp(val('su-name'), val('su-email'), val('su-password'));
    if (err) {
      submit.disabled = false;
      return fail(err);
    }
    state.profile = store.current();
    go('home');
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (state.confirmDelete) { state.confirmDelete = false; render(); }
  });

  render();
})();
