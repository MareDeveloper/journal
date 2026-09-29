import { Component, OnInit, Input, OnChanges, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Trade } from '../../../core/models/trade.model';
import { Router, RouterModule } from '@angular/router';
import { TradeService } from '../../../core/services/trade.service'; // Import TradeService

interface CalendarDay {
  date: Date;
  isCurrentMonth: boolean;
  isToday: boolean;
  tradesCount: number;
  totalPnL: number;
  mainEmotion?: string;
  tradesOnDay: Trade[]; // Add this line
}

@Component({
  selector: 'app-calendar',
  standalone: true,
  imports: [CommonModule, RouterModule],
  templateUrl: './calendar.html',
  styleUrl: './calendar.scss',
})
export class Calendar implements OnInit, OnChanges {
  @Input() trades: Trade[] = [];

  currentDate: Date = new Date();
  currentMonth: number = this.currentDate.getMonth();
  currentYear: number = this.currentDate.getFullYear();
  currentMonthName: string = '';

  weekdays: string[] = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  calendarDays: CalendarDay[] = [];

  constructor(private router: Router, public tradeService: TradeService) {}

  ngOnInit(): void {
    this.generateCalendarDays();
  }

  ngOnChanges(changes: SimpleChanges): void {
    // Regenerate whenever the trades input is replaced — including when it goes
    // from populated to EMPTY (e.g. switching account type / clearing a filter).
    // The previous `this.trades.length > 0` guard left the grid showing stale
    // trades in that case.
    if (changes['trades']) {
      this.generateCalendarDays();
    }
  }

  generateCalendarDays(): void {
    this.calendarDays = [];
    this.currentMonthName = new Date(this.currentYear, this.currentMonth).toLocaleString('default', { month: 'long' });

    const firstDayOfMonth = new Date(this.currentYear, this.currentMonth, 1);
    const lastDayOfMonth = new Date(this.currentYear, this.currentMonth + 1, 0);

    // Calculate the start day of the calendar grid (to include previous month's days)
    const firstDayOfWeek = (firstDayOfMonth.getDay() + 6) % 7; // Adjust to make Monday 0

    // Calculate the end day of the calendar grid (to include next month's days)
    const lastDayOfWeek = (lastDayOfMonth.getDay() + 6) % 7;

    // Add days from the previous month
    for (let i = firstDayOfWeek; i > 0; i--) {
      const date = new Date(firstDayOfMonth);
      date.setDate(firstDayOfMonth.getDate() - i);
      this.calendarDays.push(this.createCalendarDay(date, false));
    }

    // Add days of the current month
    for (let i = 1; i <= lastDayOfMonth.getDate(); i++) {
      const date = new Date(this.currentYear, this.currentMonth, i);
      this.calendarDays.push(this.createCalendarDay(date, true));
    }

    // Add days from the next month
    for (let i = 1; this.calendarDays.length < 42; i++) {
      const date = new Date(lastDayOfMonth);
      date.setDate(lastDayOfMonth.getDate() + i);
      this.calendarDays.push(this.createCalendarDay(date, false));
    }
  }

  createCalendarDay(date: Date, isCurrentMonth: boolean): CalendarDay {
    const tradesOnDay = this.trades.filter(trade => {
      const tradeDate = this.tradeService.getTradeDate(trade);
      return tradeDate.getDate() === date.getDate() &&
             tradeDate.getMonth() === date.getMonth() &&
             tradeDate.getFullYear() === date.getFullYear();
    });

    const totalPnL = tradesOnDay.reduce((sum, trade) => sum + Number(this.tradeService.getTradeData(trade, 'profit_loss') || 0), 0);

    const emotionsOnDay = tradesOnDay.map(trade => this.tradeService.getTradeData(trade, 'pre_trade_emotion')).filter(Boolean);
    const mainEmotion = this.getMostFrequentEmotion(emotionsOnDay as string[]);

    return {
      date,
      isCurrentMonth,
      isToday: this.isToday(date),
      tradesCount: tradesOnDay.length,
      totalPnL,
      mainEmotion,
      tradesOnDay // Populate the new property
    };
  }

  previousMonth(): void {
    this.currentMonth--;
    if (this.currentMonth < 0) {
      this.currentMonth = 11;
      this.currentYear--;
    }
    this.generateCalendarDays();
  }

  nextMonth(): void {
    this.currentMonth++;
    if (this.currentMonth > 11) {
      this.currentMonth = 0;
      this.currentYear++;
    }
    this.generateCalendarDays();
  }

  isToday(date: Date): boolean {
    const today = new Date();
    return date.getDate() === today.getDate() &&
           date.getMonth() === today.getMonth() &&
           date.getFullYear() === today.getFullYear();
  }

  getMostFrequentEmotion(emotions: string[]): string | undefined {
    if (emotions.length === 0) return undefined;
    const emotionCounts = emotions.reduce((acc, emotion) => {
      acc[emotion] = (acc[emotion] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    let mostFrequentEmotion: string | undefined;
    let maxCount = 0;

    for (const emotion in emotionCounts) {
      if (emotionCounts[emotion] > maxCount) {
        maxCount = emotionCounts[emotion];
        mostFrequentEmotion = emotion;
      }
    }
    return mostFrequentEmotion;
  }

  goToTradeDetail(tradeId: string): void {
    this.router.navigate(['/journal', 'trade-detail', tradeId]);
  }

  // This method is no longer used for navigation since we navigate by tradeId
  // However, keeping it for now in case there's a different use case.
  getTradeDayRoute(day: CalendarDay): string[] {
    const formattedDate = day.date.toISOString().slice(0, 10); // Format date as YYYY-MM-DD
    return ['/journal', 'trade-detail', formattedDate];
  }
}
