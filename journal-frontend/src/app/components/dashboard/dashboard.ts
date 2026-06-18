import { Component, OnInit, OnDestroy, ChangeDetectorRef, ViewChild, ElementRef} from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterModule } from '@angular/router';
import { Subscription } from 'rxjs';
import { AuthService } from '../../core/services/auth.service';
import { TradeService } from '../../core/services/trade.service';
import { Trade } from '../../core/models/trade.model';
import { Navbar } from '../navbar/navbar';
import {Chart, registerables} from 'chart.js';

Chart.register(...registerables);

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar],
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.scss',
})
export class Dashboard implements OnInit, OnDestroy {
  // welcomeMessage: string = '';
  firstLogin: boolean = false;
  trades: Trade[] = [];
  maxAbsPnL: number = 0;
  private accountTypeSub?: Subscription;
  private currentAccountType: string = 'all';

  @ViewChild('profitChart') chartCanvas!: ElementRef;
  chart: any;
  
  
  kpi = {
    totalPnL: 0,
    winRate: 0,
    avgPnL: 0,
    totalTrades: 0,
    profitFactor: 0
  };

  emotionStats: { label: string; pnl: number; count: number; percentage?: number }[] = [];
  tagStats: { label: string; winRate: number; count: number; usagePercentage: number; trades: { id: number | string; instrument: string; pnl: number }[] }[] = [];
  hoveredTag: string | null = null;
  selectedTag: { label: string; winRate: number; count: number; usagePercentage: number; trades: { id: number | string; instrument: string; pnl: number }[] } | null = null;

  constructor(
    private router: Router,
    private authService: AuthService,
    private tradeService: TradeService,
    private cdr: ChangeDetectorRef
  ) {
    const navigation = this.router.getCurrentNavigation();
    const state = navigation?.extras.state as { welcomeMessage: string, firstLogin: boolean };
    
    if (state) {
      // this.welcomeMessage = state.welcomeMessage;
      this.firstLogin = state.firstLogin;
    }
  }

  ngOnInit() {
    // Pretplatimo se na account_type promene
    this.accountTypeSub = this.authService.accountType$.subscribe(accountType => {
      this.currentAccountType = accountType;
      this.loadTrades();
    });
  }

  ngOnDestroy() {
    if (this.accountTypeSub) {
      this.accountTypeSub.unsubscribe();
    }
  }

  loadTrades() {    
    this.clearAllData();
    
    this.tradeService.getTrades(1, 100, this.currentAccountType).subscribe({
      next: (response) => {
        try {
          // Force complete refresh by creating new trade array
          const newTrades = response.data || [];
          this.trades = newTrades;
          
          // Run calculations
          this.calculateMetrics();
          this.buildCumulativeChart();
          
          // Force new array references to ensure Angular detects changes
          this.kpi = { ...this.kpi };
          this.emotionStats = this.emotionStats ? [...this.emotionStats] : [];
          this.tagStats = this.tagStats ? [...this.tagStats] : [];
          
          this.cdr.detectChanges();
        } catch (err) {

        }
      },
      error: (error) => {
        console.error('Failed to load trades', error);
      }
    });
  }

  clearAllData() {
    this.trades = [];
    this.kpi = { totalPnL: 0, winRate: 0, avgPnL: 0, totalTrades: 0, profitFactor: 0 };
    this.emotionStats = [];
    this.tagStats = [];
    this.maxAbsPnL = 0;
    this.hoveredTag = null;
    this.selectedTag = null;
    if (this.chart) {
      this.chart.destroy();
      this.chart = null;
    }
    this.cdr.detectChanges();
  }

calculateMetrics() {
  // Always reset everything first
  this.kpi = { totalPnL: 0, winRate: 0, avgPnL: 0, totalTrades: 0, profitFactor: 0 };
  this.emotionStats = [];
  this.tagStats = [];
  this.maxAbsPnL = 0;

  if (!this.trades || this.trades.length === 0) {
    return;
  }

  const getData = (trade: any, field: string) => trade[field] ?? trade.attributes?.[field];

  // Uzimamo sve trejdove koji imaju profit_loss (zatvoreni trejdovi)
  const validTrades = this.trades.filter(t => {
    const closeReason = (getData(t, 'close_reason') || '').toLowerCase();
    const pnl = getData(t, 'profit_loss');
    
    if (pnl === null || pnl === undefined || pnl === '') return false;
    const pnlNum = Number(typeof pnl === 'string' ? pnl.replace(',', '') : pnl);
    if (isNaN(pnlNum)) return false;
    return true;
  });

  if (validTrades.length === 0) {
    return;
  }

  // KPI calculations
  let totalPnL = 0;
  let wins = 0;
  let losses = 0;
  let breakEven = 0;
  let totalGrossWin = 0;
  let totalGrossLoss = 0;

  validTrades.forEach(t => {
    let rawPnL = getData(t, 'profit_loss');
    if (typeof rawPnL === 'string') rawPnL = rawPnL.replace(',', ''); 
    const pnl = Number(rawPnL) || 0;
    totalPnL += pnl;
    if (pnl > 0) { wins++; totalGrossWin += pnl; }
    else if (pnl < 0) { losses++; totalGrossLoss += Math.abs(pnl); }
    else { breakEven++; }
  });

  const activeTrades = wins + losses;
  const winRate = activeTrades > 0 ? (wins / activeTrades) * 100 : 0;
  const profitFactor = totalGrossLoss === 0 ? totalGrossWin : (totalGrossWin / totalGrossLoss);

  this.kpi = {
    totalTrades: validTrades.length,
    totalPnL: Number(totalPnL.toFixed(2)),
    winRate: Number(winRate.toFixed(2)),
    avgPnL: Number((totalPnL / validTrades.length).toFixed(2)),
    profitFactor: Number(profitFactor.toFixed(2))
  };

  // Emotion stats
  const emotionMap = new Map<string, { pnl: number; count: number }>();
  validTrades.forEach(t => {
    let rawEmotion = getData(t, 'pre_trade_emotion') || 'Neutral';
    const cleanEmotion = rawEmotion.replace(/,/g, '').trim();
    const pnl = parseFloat(getData(t, 'profit_loss') || 0);
    const current = emotionMap.get(cleanEmotion) || { pnl: 0, count: 0 };
    emotionMap.set(cleanEmotion, {
      pnl: Number((current.pnl + pnl).toFixed(2)),
      count: current.count + 1
    });
  });

  this.emotionStats = Array.from(emotionMap.entries())
    .map(([label, data]) => ({
      label,
      pnl: data.pnl,
      count: data.count,
      avgPnL: Number((data.pnl / data.count).toFixed(2)),
      percentage: 0
    }))
    .sort((a, b) => b.pnl - a.pnl);

  this.maxAbsPnL = Math.max(...this.emotionStats.map(s => Math.abs(s.pnl)), 1);

  // Tag stats
  const tagMap = new Map<string, { wins: number; losses: number; total: number; trades: { id: number | string; instrument: string; pnl: number }[] }>();

  validTrades.forEach(t => {
    const rawTags = getData(t, 'tags');
    let tagList: any[] = [];

    if (rawTags) {
      if (Array.isArray(rawTags)) {
        tagList = rawTags;
      } else if (rawTags.data && Array.isArray(rawTags.data)) {
        tagList = rawTags.data;
      } else if (typeof rawTags === 'object' && rawTags.id) {
        tagList = [rawTags];
      }
    }

    if (tagList.length === 1 && tagList[0] && tagList[0].data && Array.isArray(tagList[0].data)) {
      tagList = tagList[0].data;
    }

    if (tagList.length === 0) return;

    const pnl = Number(getData(t, 'profit_loss') || 0);

    tagList.forEach(tagItem => {
      let tagName = tagItem.name || tagItem.attributes?.name || '';
      if (!tagName || (typeof tagName === 'string' && tagName.trim() === '')) return;
      tagName = String(tagName).trim();

      const tradeId = t.id || t.documentId || 'unknown';
      const instrument = getData(t, 'instrument_name') || getData(t, 'epic') || 'Unknown';

      const current = tagMap.get(tagName) || { wins: 0, losses: 0, total: 0, trades: [] };
      let win = current.wins;
      let loss = current.losses;
      if (pnl > 0) win++;
      else if (pnl < 0) loss++;

      tagMap.set(tagName, { 
        wins: win, 
        losses: loss, 
        total: current.total + 1,
        trades: [...current.trades, { id: tradeId, instrument, pnl }]
      });
    });
  });

  this.tagStats = Array.from(tagMap.entries())
    .map(([label, data]) => {
        const active = data.wins + data.losses;
        const rate = active > 0 ? (data.wins / active) * 100 : 0;
        return {
            label,
            winRate: rate,
            count: data.total,
            usagePercentage: (data.total / validTrades.length) * 100,
            trades: data.trades
        };
    })
    .sort((a, b) => b.winRate - a.winRate);
}
  resetKPIs() {
    this.kpi = { totalPnL: 0, winRate: 0, avgPnL: 0, totalTrades: 0, profitFactor: 0 };
    this.emotionStats = [];
    this.tagStats = [];
  }

  calculateBarHeight(pnl: number): number {
    if (!this.maxAbsPnL || this.maxAbsPnL <= 0) return 0;
    const height = (Math.abs(pnl) / this.maxAbsPnL) * 100;
    // Ensure minimum visibility - at least 4px worth of percentage
    const minHeightPct = (4 / 200) * 100; // ~2% based on 200px container
    return Math.max(height, pnl !== 0 ? minHeightPct : 0);
  }

  buildCumulativeChart() {
    // Always destroy old chart first
    if (this.chart) {
      this.chart.destroy();
      this.chart = null;
    }

    if (!this.trades || this.trades.length === 0) {
      return;
    }
    if (!this.chartCanvas) {
      return;
    }

    const getData = (trade: any, field: string) => trade[field] ?? trade.attributes?.[field];

    // Isti filter kao u calculateMetrics - samo zatvoreni trejdovi
    const closedTrades = this.trades.filter(t => {
      const pnl = getData(t, 'profit_loss');
      if (pnl === null || pnl === undefined || pnl === '') return false;
      const pnlNum = Number(typeof pnl === 'string' ? pnl.replace(',', '') : pnl);
      return !isNaN(pnlNum);
    });

    if (closedTrades.length === 0) return;

    // Sortiraj trejdove po exit_time (od najstarijeg ka najnovijem) za kumulativni prikaz
    const sortedTrades = [...closedTrades].sort((a, b) => {
      const aTime = getData(a, 'exit_time') || getData(a, 'entry_time');
      const bTime = getData(b, 'exit_time') || getData(b, 'entry_time');
      return new Date(aTime).getTime() - new Date(bTime).getTime();
    });

    // Group by date (YYYY-MM-DD format za konzistentno sortiranje)
    const tradesByDate = new Map<string, { trades: any[]; totalPnl: number }>();
    
    sortedTrades.forEach(trade => {
      const exitTime = getData(trade, 'exit_time') || getData(trade, 'entry_time');
      if (!exitTime) return;
      
      const dateKey = new Date(exitTime).toISOString().split('T')[0]; // YYYY-MM-DD
      const existing = tradesByDate.get(dateKey) || { trades: [], totalPnl: 0 };
      const pnl = Number(getData(trade, 'profit_loss') || 0);
      existing.trades.push(trade);
      existing.totalPnl += pnl;
      tradesByDate.set(dateKey, existing);
    });

    // Sortirani datumi (YYYY-MM-DD se lepo sortiraju stringovno)
    const sortedDates = Array.from(tradesByDate.keys()).sort();

    let cumulativePnl = 0;
    const labels: string[] = [];
    const chartData: number[] = [];
    const tradeCounts: number[] = [];

    sortedDates.forEach(dateKey => {
      const dayData = tradesByDate.get(dateKey)!;
      cumulativePnl += dayData.totalPnl;
      
      // Format za prikaz: "MMM DD"
      const displayDate = new Date(dateKey + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      labels.push(displayDate);
      chartData.push(cumulativePnl);
      tradeCounts.push(dayData.trades.length);
    });

    // Determine final color - green if overall positive, red if negative
    const finalValue = chartData[chartData.length - 1] || 0;
    const isPositive = finalValue >= 0;
    const lineColor = isPositive ? '#10b981' : '#ef4444';
    const fillColor = isPositive ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)';

    // Create gradient fill
    const ctx = this.chartCanvas.nativeElement.getContext('2d');
    let gradient;
    if (ctx) {
      gradient = ctx.createLinearGradient(0, 0, 0, 200);
      if (isPositive) {
        gradient.addColorStop(0, 'rgba(16, 185, 129, 0.3)');
        gradient.addColorStop(1, 'rgba(16, 185, 129, 0.02)');
      } else {
        gradient.addColorStop(0, 'rgba(239, 68, 68, 0.3)');
        gradient.addColorStop(1, 'rgba(239, 68, 68, 0.02)');
      }
    }

    this.chart = new Chart(this.chartCanvas.nativeElement, {
      type: 'line',
      data: {
        labels,
        datasets: [{
          label: 'Cumulative Profit (USD)',
          data: chartData,
          fill: true,
          borderColor: lineColor,
          backgroundColor: gradient || fillColor,
          borderWidth: 2.5,
          tension: 0.3,
          pointRadius: 0,
          pointHoverRadius: 4,
          pointHoverBackgroundColor: lineColor,
          pointHoverBorderColor: '#fff',
          pointHoverBorderWidth: 2,
        }]
      },
      options: {
        responsive: true,
        interaction: {
          intersect: false,
          mode: 'index',
        },
        maintainAspectRatio: false,
        elements: {
          line: {
            borderJoinStyle: 'round',
          }
        },
        scales: {
          x: {
            title: {display: true, text: 'Date', color: '#9ca3af'},
            grid: { display: false },
            ticks: { color: '#9ca3af' }
          },
          y: {
            beginAtZero: false,
            grid: { color: 'rgba(156, 163, 175, 0.1)' },
            ticks: { color: '#9ca3af' }
          }
        },
        plugins: {
          tooltip: {
            backgroundColor: 'rgba(30, 41, 59, 0.9)',
            titleColor: '#f1f5f9',
            bodyColor: '#f1f5f9',
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              title: (context: any) => {
                const index = context[0].dataIndex;
                return `${labels[index]} - ${tradeCounts[index]} trade${tradeCounts[index] > 1 ? 's' : ''}`;
              },
              label: (context: any) => {
                const value = context.parsed.y;
                const formatted = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
                return `Cumulative: ${formatted}`;
              }
            }
          }
        }
      }
    });
  }

  openTagPanel(stat: { label: string; winRate: number; count: number; usagePercentage: number; trades: { id: number | string; instrument: string; pnl: number }[] }) {
    this.selectedTag = stat;
  }

  closeTagPanel() {
    this.selectedTag = null;
  }

  goToTrade(tradeId: number | string) {
    this.router.navigate(['/journal', 'trade-detail', tradeId]);
  }

  logout() {
    this.authService.logout();
    this.router.navigate(['/login']);
  }
}
