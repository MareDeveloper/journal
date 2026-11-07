/**
 * SL/TP Kalkulator
 *
 * Centralizovana logika za izračunavanje Stop Loss i Take Profit nivoa.
 * Koristi se u:
 *   - Price Engine (AI Monitor)
 *   - Auto Trader
 *   - AI Monitor notifikacije (kada korisnik sam postavlja trejd)
 *
 * Problem koji rešava:
 *   LLM često postavlja SL preblizu entry point-a, što dovodi do
 *   preranog izlaska iz trejda usled normalnog market noise-a.
 *
 * Pristup:
 *   1. ATR-based minimum distance (1.5× ATR)
 *   2. Strukturalni SL iza nearest support/resistance nivoa (ako su dostupni)
 *   3. Minimum distance od entry point-a (nikad manje od 1× ATR)
 *   4. Zaokruživanje na "lepe" brojeve (psychološki nivoi)
 */

import { isCryptoPair } from '../api/agent/services/market-hours';
import { getStyleProfile, STYLE_PROFILES, TradingStyle } from './style-profile';
import { resolveSlFloor, type SlWidthResult } from './sl-width-policy';


// ================================================
// INTERFEJSI
// ================================================

export interface SLTPInput {
  direction: 'BUY' | 'SELL';
  entryPrice: number;
  atr: number;                    // Pravi ATR iz candle podataka
  marketCtx?: {
    candles: { high: number; low: number; close: number; open: number }[];
    supportLevels?: number[];
    resistanceLevels?: number[];
    supplyZones?: { min: number; max: number }[];
    demandZones?: { min: number; max: number }[];
  };
  riskRewardRatio?: number;       // Iz strategije (opciono, default 2.0)
  /**
   * Trading style korisnika (npr. 'scalping', 'day_trading', 'swing', 's_and_d'...).
   * Određuje koliko daleko SL sme da bude u odnosu na ATR timeframe-a.
   * Scalping = najuži cap, swing (dugoročni) = najširi cap.
   */
  tradingStyle?: string;
  /**
   * Trenutni spread (ask - bid) u jedinicama cene, live iz Capital tick-a.
   *
   * Koristi se kao DONJI prag za SL distancu (`minSlSpreadMult × spread`, vidi
   * STYLE_PROFILES): bez njega scalp sa tesnim stopom izlazi na prvi tick. Nije
   * vezan za instrument — spread dolazi iz tržišta.
   */
  spread?: number;
  /**
   * Maksimalna dozvoljena SL distanca od ulaza (u jedinicama cene).
   * Ako bi trejd završio sa SL distancom većom od ovog praga (npr. jer je
   * jedina dostupna struktura/demand-sveća predaleko od ulaza i ne pristaje
   * datoj timeframu), SL/TP se NE postavlja — umesto toga `calculateSLTP`
   * vraća `rejected: true`.
   *
   * Ovo sprečava "rastegnute" trejdove (npr. SL od $0.97 na 5m scalping chartu)
   * koji traju danima i donose malu dobit jer ne pristaju datoj timeframu.
   *
   * Ako nije prosleđen, koristi se interni stil-cap (`atr × STYLE_SL_CAP_MULTIPLIER`).
   *
   * Ne utiče na user-set risk % (rizik ostaje isključivo na `riskPercent` u
   * pozivajućem kodu — ovde se NIKAD ne hardkoduje).
   */
  maxStructuralSLDistance?: number;
  /**
   * Naziv instrumenta/pair-a (npr. "BTC/USD", "EUR/USD"). Koristi se za
   * crypto-aware stil-cap: kripto ima mnogo veći ATR u apsolutnim poenima,
   * pa mu treba širi SL cap da strukturne zone ne bi bile lažno odbijene
   * kao "previše rastegnute" za dati stil.
   */
  instrumentName?: string;
  /**
   * Balans naloga i rizik za ovaj trejd. Kada su prosleđeni, `calculateSLTP`
   * primenjuje SL WIDTH POLICY (services/sl-width-policy.ts): minimalna SL
   * distanca se skalira po veličini naloga, pa mali nalozi (< $1000) dobijaju
   * širi stop da ih tržišni šum ne bi izbacio. Bez ovih polja ponašanje ostaje
   * identično starom (samo ATR/spread floor).
   */
  accountBalance?: number;
  /** Rizik u account valuti (`balance × riskPercent / 100`). */
  riskAmount?: number;
  /** Brokerov minimum deal size — koristi se za feasibility guard. */
  minDealSize?: number;
  /** Brokerov minimalni stop distance — floor nikad ispod ovoga. */
  minStopDistance?: number;
  /** Per-user opt-out iz small-account proširenja (default: uključeno). */
  smallAccountSl?: boolean;
}

export interface SLTPResult {
  stopLoss: number | null;
  takeProfit: number | null;
  priceRisk: number;
  slDistance: number;             // Apsolutna distance od entry do SL
  slMethod: 'structural' | 'atr_structural' | 'atr_minimum' | 'aggressive' | 'rejected';
  tpMethod: 'risk_reward' | 'resistance_level';
  /**
   * SL je proširen jer je bio bliži od minimalno dozvoljene distance:
   *   - 'spread'        → `minSlSpreadMult × spread` (STYLE_PROFILES)
   *   - 'small_account' → SL WIDTH POLICY za male naloge (< $1000)
   *   - 'broker_min'    → brokerov `minStopDistance` (+ margin)
   */
  slFloorApplied?: 'spread' | 'small_account' | 'broker_min';
  /** Detalj proširenja (za log/dijagnostiku). */
  slFloorDetail?: string;
  /**
   * Da li je trejd odbijen jer je SL/TP rastojanje preveliko za dati trading stil
   * (trejd "rastegnut" — ne pristaje timeframu, trajao bi danima itd.).
   * Kada je `true`, pozivalac NE sme da izvrši trejd.
   */
  rejected?: boolean;
  /** Razlog odbijanja (za log/UI). Popunjeno kada je `rejected: true`. */
  rejectReason?: string;
  /**
   * Rezultat SL WIDTH POLICY (primenjen samo kada je pozivalac prosledio
   * `accountBalance` + `riskAmount`). Sadrži razlog proširenja i feasibility
   * informaciju (`maxFeasibleSL`) za log/UI.
   */
  slWidthPolicy?: SlWidthResult;
}

// ================================================
// KONSTANTE
// ================================================

/** Minimalni ATR multiplikator za SL distancu */
const MIN_ATR_MULTIPLIER = 1.0;
/** Preporučeni ATR multiplikator */
const RECOMMENDED_ATR_MULTIPLIER = 1.5;
/** Default Risk:Reward ratio */
const DEFAULT_RR = 2.0;

/**
 * Maksimalni SL cap (u × ATR timeframe-a) po trading stilu.
 *
 * Problem koji rešava:
 *   Strukturalna S/D zona može biti široka (npr. od 5m sveće sa velikim wick-om),
 *   pa `calculateSLTP` stavi SL daleko od entry-ja ($0.97 na 5m chartu).
 *   To pravi trejd koji se ne može zatvoriti u razumnom vremenu za taj timeframe.
 *
 * Ovim kapujemo SL distancu na `capMultiplier × ATR` — ATR je specifičan za
 * timeframe (5m ATR je mali, 4H ATR je veliki), pa isti relativni multiplikator
 * radi ispravno na SVIM timeframe-ovima.
 *
 * Stilovi koji drže pozicije kraće (scalping) dobijaju uži cap,
 * dugoročni stilovi (swing) širi cap.
 */
const STYLE_SL_CAP_MULTIPLIER: Record<string, number> = {
  ...Object.fromEntries(
    // Jedan izvor istine: cap po stilu dolazi iz STYLE_PROFILES (style-profile.ts).
    (Object.keys(STYLE_PROFILES) as TradingStyle[]).map((s) => [s, STYLE_PROFILES[s].slCapAtr])
  ),
};

/**
 * Crypto-aware faktor za SL cap.
 *
 * Kripto (BTC/ETH/...) ima daleko veći ATR u APSOLUTNIM poenima od forexa na
 * istoj ceni (BTC ~83.000 sa ATR ~25 na 15m vs EUR/USD ~1.08 sa ATR ~0.0008).
 * Strukturne S/D zone na kriptu su zato prirodno desetine poena daleko od
 * entry-ja — što bi uz forex-kalibrisan stil-cap (2.5× ATR) bilo lažno
 * odbijeno kao "trade would be stretched" iako je za kripto to normalna
 * udaljenost.
 *
 * Zato kriptu dozvoljavamo širi cap (× faktor) da struktura može da prođe.
 * Faktor je primenjen samo kao GORNJA granica — ako je struktura blizu,
 * trejd i dalje koristi uži SL (nikad se ne širi silom).
 */
const CRYPTO_SL_CAP_FACTOR = 1.6;


/** Default cap ako stil nije poznat */
const DEFAULT_SL_CAP_MULTIPLIER = 3.0;

/**
 * Dva RAZDVOJENA lookback-a po trading stilu (broj sveća), jer dve svrhe imaju
 * suprotne potrebe:
 *
 *   1. STYLE_ZONE_LOOKBACK — koliko najnovijih sveća se koristi za S/D zone i
 *      support/resistance. Treba da bude KRATAK (sveže zone → tesan SL/TP).
 *   2. STYLE_LLM_CANDLE_COUNT — koliko sveća se šalje LLM-u u promptu kao
 *      kontekst. Treba da bude DUŽI (više istorije → bolja procena strukture).
 *
 * Vrednosti su namerno ISPOD broja dohvaćenih sveća (5m/15m = 96, 1H/4H = 168,
 * 1D = 200), da bi stvarno ograničavale. (Ranije su vrednosti > dohvaćenog broja
 * tiho vraćale SVE sveće → široke zone, jer `slice(-N)` sa N > length vraća sve.)
 */
export const STYLE_ZONE_LOOKBACK: Record<string, number> = {
  // Jedan izvor istine: STYLE_PROFILES (style-profile.ts). Ranije su ove vrednosti
  // bile duplirane i RAZIŠLE SE između engine-a (istom stilu je LLM dobijao 30 ili 60
  // sveća u zavisnosti od toga koji ga je engine pozvao).
  ...Object.fromEntries(
    (Object.keys(STYLE_PROFILES) as TradingStyle[]).map((s) => [s, STYLE_PROFILES[s].zoneLookback])
  ),
  // Legacy stilovi (postoje samo u starim zapisima, nemaju profil).
  position:    180,
  long_term:   200,
};
/** Default zone lookback ako stil nije poznat */
export const DEFAULT_ZONE_LOOKBACK = 100;

export const STYLE_LLM_CANDLE_COUNT: Record<string, number> = {
  ...Object.fromEntries(
    (Object.keys(STYLE_PROFILES) as TradingStyle[]).map((s) => [s, STYLE_PROFILES[s].llmCandles])
  ),
  position:    250,
  long_term:   300,
};
/** Default LLM candle kontekst ako stil nije poznat */
export const DEFAULT_LLM_CANDLE_COUNT = 150;

// ================================================
// GLAVNA FUNKCIJA
// ================================================

/**
 * Izračunaj Stop Loss i Take Profit na osnovu ATR-a i tržišne strukture.
 *
 * Pravila:
 *   1. SL nikad nije bliže od 1× ATR od entry point-a (čak i ako je support blizu)
 *   2. Ako postoji strukturalni nivo (support/resistance) iza kojeg možemo da stavimo SL,
 *      koristimo ga — ali samo ako je udaljeniji od 1× ATR
 *   3. Ako nema strukturalnog nivoa, SL = 1.5× ATR od entry point-a
 *   4. TP = entryPrice ± (|entryPrice - SL| × RR)
 *   5. Ako je TP preblizu (manje od SL distance), povećavamo RR
 */
export function calculateSLTP(input: SLTPInput): SLTPResult {
  const { direction, entryPrice, atr, marketCtx, riskRewardRatio, tradingStyle } = input;
  const rr = riskRewardRatio || DEFAULT_RR;

  // ================================================
  // 1. Odredi SL distancu — maksimum od: ATR minimum, strukturalni nivo, preporučeni ATR
  // ================================================

  const atrMinDistance = atr * MIN_ATR_MULTIPLIER;
  const atrRecommendedDistance = atr * RECOMMENDED_ATR_MULTIPLIER;

  // Maksimalna dozvoljena SL distanca u × ATR timeframe-a (zavisi od trading stila).
  // Ovo sprečava da široka strukturalna S/D zona stvori SL koji je previše daleko
  // od entry-ja za dati timeframe (npr. $0.97 SL na 5m chartu koji se ne može
  // zatvoriti ceo dan). ATR je specifičan za timeframe, pa isti multiplikator
  // radi ispravno na svim timeframe-ovima (5m ATR mali → mali cap, 4H ATR veliki → veliki cap).
  const styleKey = (tradingStyle || '').trim().toLowerCase();
  let slCapMultiplier = STYLE_SL_CAP_MULTIPLIER[styleKey] || DEFAULT_SL_CAP_MULTIPLIER;
  // Crypto-aware: kripto ima veći ATR u apsolutnim poenima → širi cap da
  // strukturne zone ne budu lažno odbijene kao "previše rastegnute".
  const isCrypto = input.instrumentName ? isCryptoPair(input.instrumentName) : false;
  if (isCrypto) slCapMultiplier = slCapMultiplier * CRYPTO_SL_CAP_FACTOR;
  // Ako je pozivalac eksplicitno prosledio granicu (npr. kroz stil-okvir
  // koliko sveća LLM/backend sme da koristi za strukturu), poštujemo je.
  // U suprotnom padamo na interni stil-cap (`atr × multiplikator`).
  const maxSlDistance = input.maxStructuralSLDistance ?? atr * slCapMultiplier;

  let structuralSL: number | null = null;
  let slMethod: SLTPResult['slMethod'] = 'atr_minimum';
  /** Zašto je SL proširen (spread floor) — za log/dijagnostiku. */
  let slFloorApplied: 'spread' | 'small_account' | 'broker_min' | null = null;
  let slFloorDetail: string | null = null;

  // Strukturalni SL sme da postoji SAMO unutar stil-okvira (maxSlDistance).
  // Ako je najbliža S/D zona ili support/resistance predaleko od ulaza —
  // on pripada starijem kontekstu i ne pristaje datoj timeframu (npr. S/D nivo
  // iz pre 3h na 5m scalping chartu). Takve "daleke" nivoe ignorišemo;
  // strukturu tražimo isključivo u skorijem intervalu oko ulaza.
  if (marketCtx) {
    if (direction === 'BUY') {
      // Za BUY: SL ide ispod entry-ja — tražimo najbliži support/demand nivo ispod
      structuralSL = findBestSupportBelow(entryPrice, marketCtx, maxSlDistance);
    } else {
      // Za SELL: SL ide iznad entry-ja — tražimo najbliži rezistance/supply nivo iznad
      structuralSL = findBestResistanceAbove(entryPrice, marketCtx, maxSlDistance);
    }
  }

  let stopLoss: number;

  if (structuralSL !== null) {
    // Izračunaj distancu od entry do strukturalnog nivoa
    const structuralDistance = Math.abs(entryPrice - structuralSL);

    if (structuralDistance >= atrRecommendedDistance) {
      // Strukturalni nivo je dovoljno udaljen — koristimo ga (ali ograničen cap-om ispod)
      stopLoss = structuralSL;
      slMethod = 'structural';
    } else if (structuralDistance >= atrMinDistance) {
      // Strukturalni nivo je iznad minimuma ali ispod preporuke — proširujemo malo
      // Postavi SL malo ispod/iznad strukturalnog nivoa + buffer
      const buffer = atr * 0.3; // 0.3× ATR buffer
      if (direction === 'BUY') {
        stopLoss = structuralSL - buffer;
      } else {
        stopLoss = structuralSL + buffer;
      }
      slMethod = 'atr_structural';
    } else {
      // Strukturalni nivo je preblizu — ignorišemo ga, koristimo ATR preporuku
      // Ovo sprečava SL koji je preblizu entry-ju čak i ako postoji "support" na tom nivou
      if (direction === 'BUY') {
        stopLoss = entryPrice - atrRecommendedDistance;
      } else {
        stopLoss = entryPrice + atrRecommendedDistance;
      }
      slMethod = 'atr_structural'; // Koristili smo strukturu indirektno
    }
  } else {
    // Nema strukturalnog nivoa — koristimo ATR preporuku
    if (direction === 'BUY') {
      stopLoss = entryPrice - atrRecommendedDistance;
    } else {
      stopLoss = entryPrice + atrRecommendedDistance;
    }
    slMethod = 'atr_minimum';
  }

  // ================================================
  // 2a. CLAMP na stil-cap (pre reject-a)
  // ================================================
  // Struktura je već prošla `withinOkvir` (nivo unutar cap-a), ali:
  //   - buffer (0.3×ATR za atr_structural, ili 0.03% levela) može pogurati SL
  //     malo PREKO cap-a (za scalping je 0.3×ATR = 20% cap-a!), i
  //   - float roundoff može učiniti da distanca bude mikronski > cap.
  // Bilo bi besmisleno odbiti ovakav trejd (struktura JE validna). Zato SL
  // ograničavamo na cap umesto da odbijemo — trejd ulazi sa malo uužim SL-om.
  // PRAVI reject („rastegnut“ trejd) je onda samo kad distanca premaši cap
  // ZNATNO (vidi SL_CAP_TOLERANCE ispod — poziva se samo kad je struktura bila
  // izvan okvira, što se ovde ne može dogoditi jer `withinOkvir` filtrira).
  if (maxSlDistance > 0) {
    const dist = Math.abs(entryPrice - stopLoss);
    if (dist > maxSlDistance) {
      stopLoss = direction === 'BUY'
        ? entryPrice - maxSlDistance
        : entryPrice + maxSlDistance;
    }
  }

  // ================================================
  // 2a. SPREAD FLOOR — SL nikad bliže od min × spread za taj stil
  // ================================================
  // Za scalping je ovo ključno: 1.5×ATR na 5m može biti isti red veličine kao spread,
  // pa pozicija izlazi na prvi tick iako je smer bio tačan. Prag je izveden iz
  // STYLE_PROFILES (minSlSpreadMult), pa važi za svaki instrument bez hardkodovanja —
  // spread se dobija live iz Capital tick-a (bid/ask), ne iz konstante.
  {
    const profile = getStyleProfile(styleKey);
    const spread = Number((input as any).spread);
    if (Number.isFinite(spread) && spread > 0) {
      const spreadFloor = spread * profile.minSlSpreadMult;
      const dist = Math.abs(entryPrice - stopLoss);
      if (dist > 0 && dist < spreadFloor) {
        // Ako bi čak i sam spread-floor premašio stil-cap, setup je NETRADABLE za taj
        // stil (stop bi morao biti bliži od spread-a). To nije "rastegnut" trejd —
        // odbijamo ga jasnim razlogom umesto da ga gurnemo u SL-cap reject.
        const capForFloor = input.maxStructuralSLDistance ?? atr * slCapMultiplier;
        if (capForFloor > 0 && spreadFloor > capForFloor) {
          return {
            stopLoss: null,
            takeProfit: null,
            priceRisk: 0,
            slDistance: spreadFloor,
            slMethod: 'rejected',
            tpMethod: 'risk_reward',
            rejected: true,
            rejectReason:
              `Spread floor ${spreadFloor.toFixed(6)} (${profile.minSlSpreadMult}× spread ` +
              `${spread.toFixed(6)}) exceeds the ${styleKey || 'default'} style cap ` +
              `${capForFloor.toFixed(6)} — the stop cannot be placed outside the spread.`,
          };
        }
        stopLoss = direction === 'BUY' ? entryPrice - spreadFloor : entryPrice + spreadFloor;
        slFloorApplied = 'spread';
        slFloorDetail = `${profile.minSlSpreadMult}× spread (${spreadFloor.toFixed(6)}) vs ${dist.toFixed(6)}`;
      }
    }
  }

  // ================================================
  // 2a-bis. SL WIDTH POLICY — mali nalozi dobijaju širi stop
  // ================================================
  // Incident: crude oil na $50–60 nalogu, entry 100.693 / SL 100.5 (0.19) — uže od
  // range-a jedne 15m sveće, pa je normalan retracement izbacio trejd. Ništa iznad
  // nije sprečavalo tako uzak stop: 1.5×ATR je istovremeno bio PREPORUKA i CAP.
  //
  // Ovaj blok podiže stop na `slFloor` koji se skalira po BALANSU naloga
  // (services/sl-width-policy.ts): $50 → ~4.4×ATR, $999 → ~2.25×ATR, ≥$2000 → 1.5×ATR.
  // Rizik se NE povećava — sizing i dalje drži `size × slDistance ≤ riskAmount`;
  // širi stop samo smanjuje veličinu pozicije.
  //
  // Feasibility guard: floor nikad ne prelazi `riskAmount / minDealSize`, jer bi
  // širi stop spustio poziciju ispod brokerovog minimuma i trejd bi bio nemoguć.
  let slWidthPolicy: SlWidthResult | undefined;
  if (input.accountBalance && input.accountBalance > 0) {
    const profile = getStyleProfile(styleKey);
    // `spread` je opciono polje ulaza (`SLTPInput.spread`, live ask − bid). Ranije
    // se čitalo kroz `(input as any)`, a nijedan pozivalac ga nije prosleđivao —
    // pa je `minSlSpreadMult` floor (STYLE_PROFILES) bio praktično mrtav.
    const spread = Number(input.spread);
    slWidthPolicy = resolveSlFloor({
      atr,
      accountBalance: input.accountBalance,
      riskAmount: input.riskAmount ?? 0,
      minDealSize: input.minDealSize,
      minStopDistance: input.minStopDistance,
      spread: Number.isFinite(spread) && spread > 0 ? spread : undefined,
      minSlSpreadMult: profile.minSlSpreadMult,
      smallAccountBoost: input.smallAccountSl !== false,
    });

    if (slWidthPolicy.slFloor > 0) {
      const dist = Math.abs(entryPrice - stopLoss);
      if (dist > 0 && dist < slWidthPolicy.slFloor) {
        stopLoss = direction === 'BUY'
          ? entryPrice - slWidthPolicy.slFloor
          : entryPrice + slWidthPolicy.slFloor;
        // Prioritet labele: brokerov minimum > spread > small account.
        // `broker_min` je restrikcija (stop ISPOD njega broker odbija), pa je
        // važniji od „mali nalog" objašnjenja — ranije je `spread` pobedjivao
        // i kada je stvarni razlog bio brokerov minimum.
        slFloorApplied = slWidthPolicy.floorSource === 'broker_min'
          ? 'broker_min'
          : slWidthPolicy.floorSource === 'spread'
            ? 'spread'
            : 'small_account';
        slFloorDetail =
          `SL ${dist.toFixed(6)} → ${slWidthPolicy.slFloor.toFixed(6)} by SL width policy ` +
          `(${slWidthPolicy.floorSource}${slWidthPolicy.smallAccount ? `, small account $${input.accountBalance.toFixed(2)}` : ''}, ` +
          `${slWidthPolicy.effectiveAtrMultiplier.toFixed(2)}× ATR)`;
        if (slWidthPolicy.limitedByDealSize) {
          slFloorDetail +=
            ` [limited by minDealSize ${input.minDealSize}: max feasible stop ` +
            `${slWidthPolicy.maxFeasibleSL.toFixed(6)}]`;
        }
      }
    }
  }

  // ================================================
  // 2b. SL RANGE CHECK — odbij trejd ako je SL "rastegnut" preko stil-okvira
  // ================================================
  // Ako bi SL distance premašila maksimalnu dozvoljenu za dati trading stil
  // (za scalping najuži, za swing najširi), to znači da jedina dostupna
  // struktura/SD zona je predaleko od ulaza i ne pristaje datoj timeframu.
  // Takav trejd bi trajao danima i (sa fiksnim user-set risk %) davao toliko
  // male pozicije (~6 jedinica) da nije vredan. Umesto da "ulepimo" SL na cap
  // i uđemo silom, odbijamo trejd — pozivalac NE sme da ga izvrši.
  //
  // Ovo je GLOBALNO za sve stilove (scalping/day_trading/s_and_r/s_and_d/
  // combined/swing) i za sve timeframove, bez hardkodovanja user-set risk %.
  //
  // TOLERANCIJA (0.5% relativno): reject samo ako distanca REALNO premašuje cap.
  // Bez ovoga je granični slučaj lažno odbijao trejd:
  //   - Kad nema strukture, fallback SL = 1.5×ATR; za `scalping` je cap TAKOĐE
  //     1.5×ATR → float roundoff (`0.4066100000000006 > 0.40661`) je pravio
  //     "SL distance 0.40661 exceeds max 0.40661" (identične brojke) i odbijao
  //     svaki trejd bez strukture. Isto važi za 0.03% buffer na granici cap-a.
  // Ta razlika je mikronska i NIJE "trade would be stretched" — zato je
  // ignorišemo.
  const SL_CAP_TOLERANCE = 0.005; // 0.5% relativno
  const rawSlDistance = Math.abs(entryPrice - stopLoss);
  const exceedsCap = maxSlDistance > 0 && rawSlDistance > maxSlDistance * (1 + SL_CAP_TOLERANCE);
  if (exceedsCap) {
    try {
      // eslint-disable-next-line no-console
      console.log(
        `[SLTP] 🔴 REJECT: SL too wide for style "${styleKey || 'default'}" — ` +
        `raw dist ${rawSlDistance.toFixed(5)} > max ${maxSlDistance.toFixed(5)} (` +
        `${slCapMultiplier}× ATR). Zone too far — skipping trade instead of opening a "stretched" one.`
      );
    } catch { /* ignore */ }

    return {
      stopLoss: null,
      takeProfit: null,
      priceRisk: 0,
      slDistance: rawSlDistance,
      slMethod: 'rejected',
      tpMethod: 'risk_reward',
      rejected: true,
      rejectReason:
        `SL distance ${rawSlDistance.toFixed(5)} exceeds max ${maxSlDistance.toFixed(5)} ` +
        `for trading style "${styleKey || 'default'}". Zone/structure is too far from entry — ` +
        `trade would be stretched and not suit the timeframe.`,
    };
  }

  // ================================================
  // 2b. Zaokruži SL na "lep" broj (psychološki nivo)
  // ================================================
  stopLoss = roundToNicePrice(stopLoss, direction === 'BUY' ? 'down' : 'up');

  const priceRisk = Math.abs(entryPrice - stopLoss);

  // ================================================
  // 3. Izračunaj Take Profit
  // ================================================
  let takeProfit: number;
  let tpMethod: SLTPResult['tpMethod'] = 'risk_reward';

  // Proveri da li postoji resistance/support nivo koji može poslužiti kao TP
  if (marketCtx && direction === 'BUY') {
    const resistanceTP = findNearestResistanceAbove(entryPrice, marketCtx);
    if (resistanceTP !== null) {
      const resistanceDistance = resistanceTP - entryPrice;
      const minTPDistance = priceRisk * rr;
      
      if (resistanceDistance >= minTPDistance && resistanceDistance <= minTPDistance * 1.5) {
        // Resistance nivo je na/iza RR target-a — koristimo ga
        takeProfit = resistanceTP;
        tpMethod = 'resistance_level';
      } else {
        // Koristi RR
        takeProfit = direction === 'BUY'
          ? entryPrice + minTPDistance
          : entryPrice - minTPDistance;
        tpMethod = 'risk_reward';
      }
    } else {
      takeProfit = entryPrice + priceRisk * rr;
    }
  } else if (marketCtx && direction === 'SELL') {
    const supportTP = findNearestSupportAbove(entryPrice, marketCtx);
    if (supportTP !== null) {
      const supportDistance = entryPrice - supportTP;
      const minTPDistance = priceRisk * rr;
      
      if (supportDistance >= minTPDistance && supportDistance <= minTPDistance * 1.5) {
        takeProfit = supportTP;
        tpMethod = 'resistance_level';
      } else {
        takeProfit = entryPrice - priceRisk * rr;
      }
    } else {
      takeProfit = entryPrice - priceRisk * rr;
    }
  } else {
    takeProfit = direction === 'BUY'
      ? entryPrice + priceRisk * rr
      : entryPrice - priceRisk * rr;
  }

  // Zaokruži TP na "lep" broj
  takeProfit = roundToNicePrice(takeProfit, direction === 'BUY' ? 'up' : 'down');

  // ================================================
  // 3b. SAFETY: nikad ne vrati TP bliži od SL distance
  // ================================================
  // Bez ovoga bi TP mogao da bude BLIŽI od SL-a (RR < 1:1 — npr. SL 2× veći od TP),
  // ako strukturni nivo ili zaokruživanje pokvare cilj. Garantujemo najmanje
  // `rr × risk` (a nikad manje od 1× risk).
  const minAllowedTPDistance = priceRisk * Math.max(rr, 1.0);
  if (Math.abs(takeProfit - entryPrice) < minAllowedTPDistance) {
    takeProfit = direction === 'BUY'
      ? entryPrice + minAllowedTPDistance
      : entryPrice - minAllowedTPDistance;
    takeProfit = roundToNicePrice(takeProfit, direction === 'BUY' ? 'up' : 'down');
  }

  const slDistance = priceRisk;

  return {
    stopLoss,
    takeProfit,
    priceRisk,
    slDistance,
    slMethod,
    tpMethod,
    ...(slFloorApplied ? { slFloorApplied, slFloorDetail: slFloorDetail || undefined } : {}),
    ...(slWidthPolicy ? { slWidthPolicy } : {}),
  };
}

// ================================================
// POMOĆNE FUNKCIJE
// ================================================

/**
 * Pronađi najbolji support nivo ispod cene za BUY SL.
 * U obzir se uzimaju: demandZones (prioritet), supportLevels, candle low-ovi.
 */
function findBestSupportBelow(
  price: number,
  ctx: { candles: { high: number; low: number; close: number; open: number }[]; supportLevels?: number[]; demandZones?: { min: number; max: number }[] },
  maxDistance?: number
): number | null {
  let bestLevel: number | null = null;

  // Helper: da li je nivo dozvoljen (u stil-okviru oko ulaza)?
  const withinOkvir = (level: number): boolean =>
    maxDistance === undefined || maxDistance <= 0 || Math.abs(price - level) <= maxDistance;

  // 1. Demand zone ispod cene (najveći prioritet — institucionalni nivo)
  if (ctx.demandZones && ctx.demandZones.length > 0) {
    for (const dz of ctx.demandZones) {
      if (dz.min < price) {
        const zoneLow = Math.min(dz.min, dz.max);
        // Uzmi donji deo zone (konzervativno)
        if (withinOkvir(zoneLow) && (bestLevel === null || zoneLow > bestLevel)) {
          bestLevel = zoneLow;
        }
      }
    }
  }

  // 2. Support level ispod cene
  if (ctx.supportLevels && ctx.supportLevels.length > 0) {
    for (const sl of ctx.supportLevels) {
      if (sl < price) {
        if (withinOkvir(sl) && (bestLevel === null || sl > bestLevel)) {
          bestLevel = sl;
        }
      }
    }
  }

  // 3. Najniži low od poslednjih N sveća ispod cene
  //    Ovo je fallback — uzimamo najniži low od poslednjih 5 sveća
  //    koji je ispod cene, ali ne niži od poslednjih 20 sveća (preširoko)
  if (ctx.candles && ctx.candles.length > 3) {
    const recentCandles = ctx.candles.slice(-5);
    for (const c of recentCandles) {
      if (c.low < price) {
        if (withinOkvir(c.low) && (bestLevel === null || c.low > bestLevel)) {
          bestLevel = c.low;
        }
      }
    }
  }

  // Dodaj mali buffer ispod nivoa (0.05× ATR procenat)
  if (bestLevel !== null) {
    const buffer = bestLevel * 0.0003; // 0.03% buffer ispod support-a
    bestLevel = bestLevel - buffer;
  }

  return bestLevel;
}

/**
 * Pronađi najbolji resistance nivo iznad cene za SELL SL.
 * U obzir se uzimaju: supplyZones (prioritet), resistanceLevels, candle high-ovi.
 */
function findBestResistanceAbove(
  price: number,
  ctx: { candles: { high: number; low: number; close: number; open: number }[]; resistanceLevels?: number[]; supplyZones?: { min: number; max: number }[] },
  maxDistance?: number
): number | null {
  let bestLevel: number | null = null;

  // Helper: da li je nivo dozvoljen (u stil-okviru oko ulaza)?
  const withinOkvir = (level: number): boolean =>
    maxDistance === undefined || maxDistance <= 0 || Math.abs(price - level) <= maxDistance;

  // 1. Supply zone iznad cene (najveći prioritet — institucionalni nivo)
  if (ctx.supplyZones && ctx.supplyZones.length > 0) {
    for (const sz of ctx.supplyZones) {
      if (sz.max > price) {
        const zoneHigh = Math.max(sz.min, sz.max);
        if (withinOkvir(zoneHigh) && (bestLevel === null || zoneHigh < bestLevel)) {
          bestLevel = zoneHigh;
        }
      }
    }
  }

  // 2. Resistance level iznad cene
  if (ctx.resistanceLevels && ctx.resistanceLevels.length > 0) {
    for (const rl of ctx.resistanceLevels) {
      if (rl > price) {
        if (withinOkvir(rl) && (bestLevel === null || rl < bestLevel)) {
          bestLevel = rl;
        }
      }
    }
  }

  // 3. Najviši high od poslednjih N sveća iznad cene
  if (ctx.candles && ctx.candles.length > 3) {
    const recentCandles = ctx.candles.slice(-5);
    for (const c of recentCandles) {
      if (c.high > price) {
        if (withinOkvir(c.high) && (bestLevel === null || c.high < bestLevel)) {
          bestLevel = c.high;
        }
      }
    }
  }

  // Dodaj mali buffer iznad nivoa
  if (bestLevel !== null) {
    const buffer = bestLevel * 0.0003; // 0.03% buffer iznad resistance
    bestLevel = bestLevel + buffer;
  }

  return bestLevel;
}

/**
 * Pronađi najbliži resistance nivo iznad cene (za BUY TP).
 */
function findNearestResistanceAbove(
  price: number,
  ctx: { resistanceLevels?: number[]; supplyZones?: { min: number; max: number }[] }
): number | null {
  let nearest: number | null = null;

  if (ctx.resistanceLevels) {
    for (const rl of ctx.resistanceLevels) {
      if (rl > price) {
        if (nearest === null || rl < nearest) {
          nearest = rl;
        }
      }
    }
  }

  if (ctx.supplyZones) {
    for (const sz of ctx.supplyZones) {
      const zoneHigh = Math.max(sz.min, sz.max);
      if (zoneHigh > price) {
        if (nearest === null || zoneHigh < nearest) {
          nearest = zoneHigh;
        }
      }
    }
  }

  return nearest;
}

/**
 * Pronađi najbliži support nivo ispod cene (za SELL TP).
 */
function findNearestSupportAbove(
  price: number,
  ctx: { supportLevels?: number[]; demandZones?: { min: number; max: number }[] }
): number | null {
  let nearest: number | null = null;

  if (ctx.supportLevels) {
    for (const sl of ctx.supportLevels) {
      if (sl < price) {
        if (nearest === null || sl > nearest) {
          nearest = sl;
        }
      }
    }
  }

  if (ctx.demandZones) {
    for (const dz of ctx.demandZones) {
      const zoneLow = Math.min(dz.min, dz.max);
      if (zoneLow < price) {
        if (nearest === null || zoneLow > nearest) {
          nearest = zoneLow;
        }
      }
    }
  }

  return nearest;
}

/**
 * Zaokruži cenu na "lep" broj.
 * Pravila:
 *   - Ispod 1: zaokruži na 4 decimale (forex)
 *   - 1-100: zaokruži na 2 decimale
 *   - 100-1000: zaokruži na 1 decimalu
 *   - 1000+: zaokruži na 0 decimala (cele brojeve)
 *   direction: 'up' (za TP BUY / SL SELL) ili 'down' (za SL BUY / TP SELL)
 */
export function roundToNicePrice(price: number, direction: 'up' | 'down'): number {
  const absPrice = Math.abs(price);

  let decimals: number;
  let roundingBase: number;

  if (absPrice < 1) {
    decimals = 4;
    roundingBase = 0.0001;
  } else if (absPrice < 100) {
    decimals = 2;
    roundingBase = 0.01;
  } else if (absPrice < 1000) {
    decimals = 1;
    roundingBase = 0.1;
  } else {
    decimals = 0;
    roundingBase = 1;
  }

  if (direction === 'up') {
    // Zaokruži na više (ceil)
    return Math.ceil(price / roundingBase) * roundingBase;
  } else {
    // Zaokruži na niže (floor)
    return Math.floor(price / roundingBase) * roundingBase;
  }
}

/**
 * Izračunaj jednostavni ATR iz niza sveća.
 * Koristi se kada nemamo direktan ATR izvor.
 */
export function calculateATRFromCandles(
  candles: { high: number; low: number; close: number }[],
  period: number = 14
): number {
  if (candles.length < 2) return 0;

  const lookback = Math.min(period, candles.length - 1);
  let sumTR = 0;

  for (let i = candles.length - lookback; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose)
    );
    sumTR += tr;
  }

  return sumTR / lookback;
}

/**
 * Izračunaj dinamički RR (Risk:Reward) na osnovu:
 *   - LLM confidence: viši confidence = viši RR
 *   - Wick rejection ratio: jaka reakcija = viši RR
 *   - Zone width: uska zona = bolji RR (tighter stop)
 *   - ATR volatilnost: veća volatilnost = veći RR (do limita)
 * Ista logika kao PriceEngine.calculateDynamicRR().
 */
export function calculateDynamicRR(
  confidence: number,
  lastCandle: { high: number; low: number; close: number; open: number } | null,
  direction: 'BUY' | 'SELL' | null,
  entryPrice: number,
  atr: number,
  zoneWidth?: number, // Širina zone za dodatni faktor
  /**
   * Trading stil — bazni RR dolazi iz STYLE_PROFILES (scalping traži manji RR jer je
   * ciljni pokret mali; swing isti broj). Bez stila ostaje legacy 2.0.
   */
  tradingStyle?: string
): number {
  let rr = tradingStyle ? getStyleProfile(tradingStyle).baseRR : 2.0;

  // Faktor 1: Confidence (0-100)
  //
  // NE SPUŠTA RR ISPOD baseRR. Ranije je `confidence < 50` oduzimao 0.5 od RR-a,
  // pa je baseRR 2.0 postajao 1:1.5 — uz win rate ispod 40% to je matematički
  // gubitak (break-even za 1:1.5 je 40%). Confidence sada ima svoj gate
  // (`minConfidence`), pa nema potrebe da isti signal još jednom kazni trejd
  // kroz lošiji RR: nizak confidence = NE ULAZI, visok = bolji RR.
  if (confidence >= 85) rr += 0.8;
  else if (confidence >= 75) rr += 0.5;
  else if (confidence >= 60) rr += 0.2;
  // confidence < 60 → baseRR ostaje netaknut (nikad ispod strategijinog cilja)

  // Faktor 2: Wick rejection strength
  if (lastCandle && direction) {
    const candleRange = lastCandle.high - lastCandle.low;
    if (candleRange > 0) {
      let rejectionRatio = 0;
      if (direction === 'BUY') {
        const lowerTail = Math.min(lastCandle.open, lastCandle.close) - lastCandle.low;
        rejectionRatio = lowerTail / candleRange;
      } else {
        const upperWick = lastCandle.high - Math.max(lastCandle.open, lastCandle.close);
        rejectionRatio = upperWick / candleRange;
      }
      if (rejectionRatio > 0.6) rr += 0.5;
      else if (rejectionRatio > 0.4) rr += 0.3;
      else if (rejectionRatio > 0.25) rr += 0.1;
    }
  }

  // Faktor 3: Zone width — uska zona = bolji RR
  if (zoneWidth && zoneWidth > 0 && entryPrice > 0) {
    const zoneRatio = zoneWidth / entryPrice;
    if (zoneRatio < 0.001) rr += 0.3; // Very narrow zone
  }

  // Faktor 4: ATR volatilnost
  const atrPercent = entryPrice > 0 ? (atr / entryPrice) * 100 : 0;
  if (atrPercent > 0.5) rr = Math.min(rr + 0.3, 5.0);
  else if (atrPercent < 0.1) rr = Math.max(rr - 0.3, 1.0);

  return Math.min(Math.max(Math.round(rr * 10) / 10, 1.0), 5.0);
}
