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
}

export interface SLTPResult {
  stopLoss: number;
  takeProfit: number;
  priceRisk: number;
  slDistance: number;             // Apsolutna distance od entry do SL
  slMethod: 'structural' | 'atr_structural' | 'atr_minimum' | 'aggressive';
  tpMethod: 'risk_reward' | 'resistance_level';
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
  const { direction, entryPrice, atr, marketCtx, riskRewardRatio } = input;
  const rr = riskRewardRatio || DEFAULT_RR;

  // ================================================
  // 1. Odredi SL distancu — maksimum od: ATR minimum, strukturalni nivo, preporučeni ATR
  // ================================================

  const atrMinDistance = atr * MIN_ATR_MULTIPLIER;
  const atrRecommendedDistance = atr * RECOMMENDED_ATR_MULTIPLIER;

  let structuralSL: number | null = null;
  let slMethod: SLTPResult['slMethod'] = 'atr_minimum';

  if (marketCtx) {
    if (direction === 'BUY') {
      // Za BUY: SL ide ispod entry-ja — tražimo najbliži support/demand nivo ispod
      structuralSL = findBestSupportBelow(entryPrice, marketCtx);
    } else {
      // Za SELL: SL ide iznad entry-ja — tražimo najbliži rezistance/supply nivo iznad
      structuralSL = findBestResistanceAbove(entryPrice, marketCtx);
    }
  }

  let stopLoss: number;

  if (structuralSL !== null) {
    // Izračunaj distancu od entry do strukturalnog nivoa
    const structuralDistance = Math.abs(entryPrice - structuralSL);

    if (structuralDistance >= atrRecommendedDistance) {
      // Strukturalni nivo je dovoljno udaljen — koristimo ga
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
  // 2. Zaokruži SL na "lep" broj (psychološki nivo)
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
      
      if (resistanceDistance >= minTPDistance * 0.8 && resistanceDistance <= minTPDistance * 1.5) {
        // Resistance nivo je blizu RR target-a — koristimo ga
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
      
      if (supportDistance >= minTPDistance * 0.8 && supportDistance <= minTPDistance * 1.5) {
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

  const slDistance = priceRisk;

  return {
    stopLoss,
    takeProfit,
    priceRisk,
    slDistance,
    slMethod,
    tpMethod,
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
  ctx: { candles: { high: number; low: number; close: number; open: number }[]; supportLevels?: number[]; demandZones?: { min: number; max: number }[] }
): number | null {
  let bestLevel: number | null = null;

  // 1. Demand zone ispod cene (najveći prioritet — institucionalni nivo)
  if (ctx.demandZones && ctx.demandZones.length > 0) {
    for (const dz of ctx.demandZones) {
      if (dz.min < price) {
        const zoneLow = Math.min(dz.min, dz.max);
        // Uzmi donji deo zone (konzervativno)
        if (bestLevel === null || zoneLow > bestLevel) {
          bestLevel = zoneLow;
        }
      }
    }
  }

  // 2. Support level ispod cene
  if (ctx.supportLevels && ctx.supportLevels.length > 0) {
    for (const sl of ctx.supportLevels) {
      if (sl < price) {
        if (bestLevel === null || sl > bestLevel) {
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
        if (bestLevel === null || c.low > bestLevel) {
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
  ctx: { candles: { high: number; low: number; close: number; open: number }[]; resistanceLevels?: number[]; supplyZones?: { min: number; max: number }[] }
): number | null {
  let bestLevel: number | null = null;

  // 1. Supply zone iznad cene (najveći prioritet — institucionalni nivo)
  if (ctx.supplyZones && ctx.supplyZones.length > 0) {
    for (const sz of ctx.supplyZones) {
      if (sz.max > price) {
        const zoneHigh = Math.max(sz.min, sz.max);
        if (bestLevel === null || zoneHigh < bestLevel) {
          bestLevel = zoneHigh;
        }
      }
    }
  }

  // 2. Resistance level iznad cene
  if (ctx.resistanceLevels && ctx.resistanceLevels.length > 0) {
    for (const rl of ctx.resistanceLevels) {
      if (rl > price) {
        if (bestLevel === null || rl < bestLevel) {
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
        if (bestLevel === null || c.high < bestLevel) {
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
  zoneWidth?: number // Širina zone za dodatni faktor
): number {
  let rr = 2.0;

  // Faktor 1: Confidence (0-100)
  if (confidence >= 85) rr += 0.8;
  else if (confidence >= 70) rr += 0.5;
  else if (confidence >= 60) rr += 0.2;
  else if (confidence < 50) rr -= 0.5;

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
