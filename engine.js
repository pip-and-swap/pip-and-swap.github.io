/*
 * Pip & Swap rules engine, bots and Fruit Swap for the web.
 * A line-for-line port of android/.../engine/{Engine,Bot,FruitSwap}.kt.
 * No DOM access here, so the same file runs in the browser and under Node for tests.
 *
 * 40 cards in four suits: one suit has 12 cards, one has 8, two have 10.
 * The GOAL suit is the same-colour partner of the 12-card suit.
 * 4 players ante 50 chips each (pot 200) and get 10 cards.
 * After trading, every goal card pays 10 from the pot and the player holding
 * the most goal cards takes whatever is left in the pot.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PipAndSwapEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // index: 0 Ember, 1 Sun, 2 Wave, 3 Leaf. partner pairs warm with warm, cool with cool.
  const SUITS = [
    { id: 0, key: 'ember', label: 'Ember', emoji: '🔥', warm: true, partner: 1 },
    { id: 1, key: 'sun', label: 'Sun', emoji: '☀️', warm: true, partner: 0 },
    { id: 2, key: 'wave', label: 'Wave', emoji: '🌊', warm: false, partner: 3 },
    { id: 3, key: 'leaf', label: 'Leaf', emoji: '🍃', warm: false, partner: 2 },
  ];

  const START_CHIPS = 350;
  const ANTE = 50;
  const CARD_VALUE = 10;
  const MAX_PRICE = 99;

  /** Random source. `next()` returns a float in [0, 1). Pass a seeded one for tests. */
  function makeRng(next) {
    const f = next || Math.random;
    return {
      double: () => f(),
      range: (lo, hi) => lo + f() * (hi - lo), // float in [lo, hi)
      int: (lo, hi) => lo + Math.floor(f() * (hi - lo)), // int in [lo, hi)
      bool: () => f() < 0.5,
      pick: (arr) => arr[Math.floor(f() * arr.length)],
      shuffle: (arr) => {
        for (let i = arr.length - 1; i > 0; i--) {
          const j = Math.floor(f() * (i + 1));
          const t = arr[i];
          arr[i] = arr[j];
          arr[j] = t;
        }
        return arr;
      },
    };
  }

  /** Small deterministic generator (mulberry32) for repeatable tests. */
  function seeded(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const ok = () => ({ type: 'ok' });
  const traded = (trade) => ({ type: 'traded', trade });
  const rejected = (reason) => ({ type: 'rejected', reason });

  class Game {
    constructor(names, roundSeconds = 240, rng = makeRng()) {
      if (names.length !== 4) throw new Error('Pip & Swap v1 is a 4-player game');
      this.rng = rng;
      this.roundSeconds = roundSeconds;
      this.players = names.map((name, id) => ({
        id,
        name,
        isBot: id !== 0,
        chips: START_CHIPS - ANTE,
        hand: [0, 0, 0, 0],
      }));
      this.pot = ANTE * this.players.length;
      /** How many cards of each suit are in the deck (hidden from players until the end). */
      this.deckCounts = [0, 0, 0, 0];
      this.bids = [null, null, null, null];
      this.offers = [null, null, null, null];
      this.trades = [];
      this.secondsLeft = roundSeconds;
      this.finished = false;
      this.payouts = [];

      const twelve = rng.int(0, 4);
      const eight = rng.pick([0, 1, 2, 3].filter((s) => s !== twelve));
      this.goal = SUITS[twelve].partner;
      for (let s = 0; s < 4; s++) this.deckCounts[s] = s === twelve ? 12 : s === eight ? 8 : 10;
      const deck = [];
      for (let s = 0; s < 4; s++) for (let n = 0; n < this.deckCounts[s]; n++) deck.push(s);
      rng.shuffle(deck);
      deck.forEach((s, i) => this.players[i % 4].hand[s]++);
    }

    cardCount(player) {
      return this.players[player].hand.reduce((a, b) => a + b, 0);
    }

    lastPrice(suit) {
      for (let i = this.trades.length - 1; i >= 0; i--) if (this.trades[i].suit === suit) return this.trades[i].price;
      return null;
    }

    /** Post a bid (an offer to buy one card). Trades at once if it reaches the current offer. */
    bid(player, suit, price) {
      if (this.finished) return rejected('Round is over');
      if (!(price >= 1 && price <= MAX_PRICE)) return rejected(`Price must be 1–${MAX_PRICE}`);
      const p = this.players[player];
      if (p.chips < price) return rejected('Not enough chips');
      const offer = this.offers[suit];
      if (offer && price >= offer.price) {
        if (offer.player === player) return rejected('That would trade with yourself');
        return this.execute(suit, offer.price, player, offer.player);
      }
      const current = this.bids[suit];
      if (current && price <= current.price) return rejected(`Bid must beat ${current.price}`);
      this.bids[suit] = { player, price };
      return ok();
    }

    /** Post an offer (an offer to sell one card). Trades at once if it reaches the current bid. */
    offer(player, suit, price) {
      if (this.finished) return rejected('Round is over');
      if (!(price >= 1 && price <= MAX_PRICE)) return rejected(`Price must be 1–${MAX_PRICE}`);
      const p = this.players[player];
      if (p.hand[suit] < 1) return rejected(`You have no ${SUITS[suit].label} to sell`);
      const bid = this.bids[suit];
      if (bid && price <= bid.price) {
        if (bid.player === player) return rejected('That would trade with yourself');
        return this.execute(suit, bid.price, bid.player, player);
      }
      const current = this.offers[suit];
      if (current && price >= current.price) return rejected(`Offer must be under ${current.price}`);
      this.offers[suit] = { player, price };
      return ok();
    }

    /** Buy one card at the current offer. */
    buy(player, suit) {
      if (this.finished) return rejected('Round is over');
      const offer = this.offers[suit];
      if (!offer) return rejected(`Nobody is offering ${SUITS[suit].label}`);
      if (offer.player === player) return rejected('That is your own offer');
      if (this.players[player].chips < offer.price) return rejected('Not enough chips');
      return this.execute(suit, offer.price, player, offer.player);
    }

    /** Sell one card at the current bid. */
    sell(player, suit) {
      if (this.finished) return rejected('Round is over');
      const bid = this.bids[suit];
      if (!bid) return rejected(`Nobody is bidding for ${SUITS[suit].label}`);
      if (bid.player === player) return rejected('That is your own bid');
      if (this.players[player].hand[suit] < 1) return rejected(`You have no ${SUITS[suit].label} to sell`);
      return this.execute(suit, bid.price, bid.player, player);
    }

    /** Remove all of one player's quotes. */
    cancelAll(player) {
      for (let i = 0; i < 4; i++) {
        if (this.bids[i] && this.bids[i].player === player) this.bids[i] = null;
        if (this.offers[i] && this.offers[i].player === player) this.offers[i] = null;
      }
    }

    execute(suit, price, buyer, seller) {
      const b = this.players[buyer];
      const s = this.players[seller];
      // A resting quote can go stale (its owner spent the chips or sold the card): drop it.
      if (b.chips < price || s.hand[suit] < 1) {
        if (this.bids[suit] && this.bids[suit].player === buyer && b.chips < price) this.bids[suit] = null;
        if (this.offers[suit] && this.offers[suit].player === seller && s.hand[suit] < 1) this.offers[suit] = null;
        return rejected('That quote is no longer good');
      }
      b.chips -= price;
      s.chips += price;
      s.hand[suit]--;
      b.hand[suit]++;
      const trade = { suit, price, buyer, seller, secondsLeft: this.secondsLeft };
      this.trades.push(trade);
      // As on a trading floor: every trade clears all markets.
      for (let k = 0; k < 4; k++) {
        this.bids[k] = null;
        this.offers[k] = null;
      }
      return traded(trade);
    }

    /** Advance the clock by one second; settles the round when time runs out. */
    tick() {
      if (this.finished) return;
      this.secondsLeft--;
      if (this.secondsLeft <= 0) {
        this.secondsLeft = 0;
        this.settle();
      }
    }

    settle() {
      if (this.finished) return;
      this.finished = true;
      const g = this.goal;
      const totalGoal = this.players.reduce((a, p) => a + p.hand[g], 0);
      const remainder = this.pot - CARD_VALUE * totalGoal;
      const best = Math.max(...this.players.map((p) => p.hand[g]));
      const winners = this.players.filter((p) => p.hand[g] === best);
      const share = Math.trunc(remainder / winners.length);
      this.payouts = this.players.map((p) => {
        const cardPay = CARD_VALUE * p.hand[g];
        const bonus = winners.includes(p) ? share : 0;
        p.chips += cardPay + bonus;
        return { player: p.id, goalCards: p.hand[g], cardPay, bonus, finalChips: p.chips, net: p.chips - START_CHIPS };
      });
    }
  }

  function choose(n, k) {
    if (k < 0 || k > n) return 0;
    let r = 1;
    for (let j = 1; j <= k; j++) r = (r * (n - k + j)) / j;
    return r;
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /**
   * A simple bot trader. It estimates how likely each suit is to be the goal
   * suit from the cards it holds, turns that into a fair price per card, then
   * quotes around that price and takes quotes that look cheap or rich.
   */
  class Bot {
    constructor(id, rng = makeRng()) {
      this.id = id;
      this.rng = rng;
    }

    /** Probability that each suit is the goal suit, given this bot's hand. */
    beliefs(hand) {
      const p = [0, 0, 0, 0];
      for (let twelve = 0; twelve < 4; twelve++) {
        for (let eight = 0; eight < 4; eight++) {
          if (eight === twelve) continue;
          let like = 1;
          for (let s = 0; s < 4; s++) like *= choose(s === twelve ? 12 : s === eight ? 8 : 10, hand[s]);
          p[SUITS[twelve].partner] += like;
        }
      }
      const total = p[0] + p[1] + p[2] + p[3];
      if (total <= 0) return [0.25, 0.25, 0.25, 0.25];
      return p.map((x) => x / total);
    }

    value(game, suit) {
      const hand = game.players[this.id].hand;
      const p = this.beliefs(hand)[suit];
      const majorityPull = Math.min(8, 2 + hand[suit]);
      let v = CARD_VALUE * p + p * majorityPull;
      const last = game.lastPrice(suit);
      if (last !== null) v = 0.7 * v + 0.3 * last;
      return v;
    }

    /** Take at most one action. Returns null when the bot decides to wait. */
    act(game) {
      if (game.finished) return null;
      const rng = this.rng;
      const id = this.id;
      const me = game.players[id];
      const suit = rng.int(0, 4);
      const v = this.value(game, suit) + rng.range(-0.7, 0.7);
      const offer = game.offers[suit];
      const bid = game.bids[suit];
      if (offer && offer.player !== id && offer.price <= v - 0.5 && me.chips >= offer.price) return game.buy(id, suit);
      if (bid && bid.player !== id && bid.price >= v + 0.5 && me.hand[suit] > 0) return game.sell(id, suit);
      if (rng.bool()) {
        if (me.chips < 1) return null;
        const price = clamp(Math.round(v - rng.int(1, 4)), 1, Math.min(MAX_PRICE, me.chips));
        if (bid && price <= bid.price) return null;
        if (offer && offer.player === id && price >= offer.price) return null;
        return game.bid(id, suit, price);
      }
      if (me.hand[suit] < 1) return null;
      const price = clamp(Math.round(v + rng.int(1, 4)), 2, MAX_PRICE);
      if (offer && price >= offer.price) return null;
      if (bid && bid.player === id && price <= bid.price) return null;
      return game.offer(id, suit, price);
    }
  }

  /**
   * Kids' game: a gentle, money-free version of the trading idea.
   * One fruit is the secret "Giggle Fruit". Friends offer one-for-one swaps and
   * Giggi gives two clues about which fruit it is NOT. Collect the Giggle Fruit!
   */
  class FruitSwap {
    constructor(rng = makeRng()) {
      this.rng = rng;
      const six = () => Array.from({ length: 6 }, () => rng.int(0, 4));
      this.basket = six();
      this.friends = [six(), six(), six()];
      this.giggle = rng.int(0, 4);
      /** Two fruits that are NOT the Giggle Fruit; the second is revealed halfway. */
      this.clues = rng.shuffle([0, 1, 2, 3].filter((f) => f !== this.giggle)).slice(0, 2);
      this.turn = 0;
      this.offer = null;
      this.nextOffer();
    }

    get finished() {
      return this.turn >= FruitSwap.TURNS;
    }
    get cluesShown() {
      return this.turn >= FruitSwap.TURNS / 2 ? 2 : 1;
    }
    get giggleCount() {
      return this.basket.filter((f) => f === this.giggle).length;
    }
    get stars() {
      return this.giggleCount >= 4 ? 3 : this.giggleCount >= 2 ? 2 : 1;
    }

    answer(accept) {
      const o = this.offer;
      if (!o) return;
      if (accept) {
        this.basket.splice(this.basket.indexOf(o.want), 1);
        this.basket.push(o.give);
        const theirs = this.friends[o.friend];
        theirs.splice(theirs.indexOf(o.give), 1);
        theirs.push(o.want);
      }
      this.turn++;
      if (this.finished) this.offer = null;
      else this.nextOffer();
    }

    nextOffer() {
      for (let n = 0; n < 40; n++) {
        const friend = this.rng.int(0, 3);
        const give = this.rng.pick(this.friends[friend]);
        const want = this.rng.pick(this.basket);
        if (give !== want) {
          this.offer = { friend, give, want };
          return;
        }
      }
      // Everyone holds the same fruit: nothing left to swap.
      this.offer = null;
      this.turn = FruitSwap.TURNS;
    }
  }
  FruitSwap.FRUITS = ['🍓', '🍊', '🍇', '🥝'];
  FruitSwap.NAMES = ['strawberry', 'orange', 'grapes', 'kiwi'];
  FruitSwap.FRIENDS = ['Momo', 'Pip', 'Bubbles'];
  FruitSwap.TURNS = 8;

  return { SUITS, START_CHIPS, ANTE, CARD_VALUE, MAX_PRICE, makeRng, seeded, Game, Bot, FruitSwap };
});
