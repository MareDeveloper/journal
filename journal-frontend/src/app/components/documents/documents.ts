import { Component } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { Navbar } from '../navbar/navbar';

@Component({
  selector: 'app-documents',
  imports: [CommonModule, RouterModule, Navbar],
  templateUrl: './documents.html',
  styleUrl: './documents.scss',
  standalone: true,
})
export class Documents {
  /** Array of all pages in the application with their documentation details */
  pages = [
    {
      id: 'dashboard',
      name: 'Dashboard',
      route: '/',
      description: 'The main analytics dashboard showing key performance indicators (KPIs) and visual data about your trading performance.',
      items: [
        { name: 'KPI Cards', description: 'Four summary cards showing Total P&L, Win Rate %, Average P&L, and Total Trades count.' },
        { name: 'Net P&L by Emotion', description: 'Bar chart visualizing profit/loss grouped by trading emotions (FOMO, Calm, Fear, etc.).' },
        { name: 'Success By Setup/Tag', description: 'Horizontal bar chart showing performance per strategy tag with win rate and trade count.' },
        { name: 'Tag Detail Panel', description: 'Click a tag to open a side panel with all trades belonging to that tag.' },
        { name: 'Cumulative Profit Chart', description: 'Line chart showing cumulative profit over time using Chart.js.' },
        { name: 'First Login Welcome', description: 'Special welcome message shown on first login to greet the user.' },
      ],
    },
    {
      id: 'journal',
      name: 'Journal',
      route: '/journal',
      description: 'The trade journal page where you can view, search, and filter all your trades in list or calendar view.',
      items: [
        { name: 'Stats Bar', description: 'Quick summary showing Total P&L, Win Rate, Profit Factor, and Best Trade.' },
        { name: 'View Toggle', description: 'Switch between List view (table) and Calendar view (monthly grid).' },
        { name: 'Search Bar', description: 'Search field to filter trades by instrument, side, status, or tags.' },
        { name: 'Trades Table (List View)', description: 'Table with columns: Date & Time, Instrument, Side (BUY/SELL), P&L, Emotions, Tags, and Status.' },
        { name: 'Pagination', description: 'Rows per page selector and pagination controls for navigating through trades.' },
        { name: 'Calendar View', description: 'Monthly calendar showing trade days with P&L per day and emotion emojis.' },
        { name: 'AI Review Panel', description: 'Slide-out panel that provides AI-powered analysis of your filtered trades.' },
        { name: 'Trade Row Click', description: 'Click any trade row to navigate to the detailed Trade Detail page.' },
      ],
    },
    {
      id: 'trade-detail',
      name: 'Trade Detail',
      route: '/journal/trade-detail/',
      description: 'Detailed view of a single trade with screenshots, AI analysis, trade metadata, and psychological notes.',
      items: [
        { name: 'Trade Summary Card', description: 'Shows instrument name, win/loss status, and total P&L amount at the top.' },
        { name: 'Screenshots Slider', description: 'Image slider to view and manage trade screenshots with prev/next navigation and thumbnails.' },
        { name: 'File Upload', description: 'Upload new screenshots (max 2MB each) for the trade.' },
        { name: 'Trade Notes', description: 'Text areas for "Lessons Learned" and "Mistakes" notes that auto-save on blur.' },
        { name: 'AI Review', description: 'Button to trigger an AI-powered analysis of the trade.' },
        { name: 'Trade Details Grid', description: 'Displays Entry Time, Exit Time, Entry Price, Exit Price, Size, Direction, Close Reason, and Status.' },
        { name: 'Psychology Section', description: 'Dropdowns to select Pre-Trade Emotion and Post-Trade Emotion from a predefined list.' },
        { name: 'Tags Management', description: 'Dropdown to add, search, or create tags that categorize the trade.' },
      ],
    },
    {
      id: 'calendar',
      name: 'Calendar',
      route: '/calendar',
      description: 'A full calendar view that visualizes trading activity by day, month, and includes AI insights.',
      items: [
        { name: 'Month Navigation', description: 'Prev/Next buttons to navigate between months, with the current month/year displayed.' },
        { name: 'Day Cells', description: 'Each day shows trade count badge and total P&L (green for profit, red for loss).' },
        { name: 'Today Highlight', description: 'Current day is visually distinguished with a special style.' },
        { name: 'Emotion Face', description: 'Displays the dominant emotion emoji for days without detailed P&L breakdown.' },
        { name: 'AI Insights Sidebar', description: 'Shows psychological tips, emotional analysis (FOMO, Patience, Revenge Trading percentages), and profitability trend mini-chart.' },
        { name: 'Ask Gemini AI', description: 'Input field at the bottom of the sidebar to ask AI questions about your trades.' },
      ],
    },
    {
      id: 'analytics',
      name: 'AI Trading Mentor',
      route: '/analytics',
      description: 'An AI-powered trading mentor that provides market overview, mentor chat, setup evaluations, and discipline tracking.',
      items: [
        { name: 'Market Overview', description: 'Strip showing real-time prices, trends, and signals (BUY/SELL/WAIT) for monitored pairs.' },
        { name: 'Global Market Status', description: 'Indicator showing "Markets Open" or "Markets Closed" based on current market hours.' },
        { name: 'Trading Style Toggle', description: 'Switch between "Swing" (Indicators + PA) and "Day" (Pure Price Action) trading styles.' },
        { name: 'Mentor Chat', description: 'Interactive chat where you can ask the AI mentor to analyze setups and get advice.' },
        { name: 'Quick Prompts', description: 'Pre-defined prompt buttons for common questions to the AI mentor.' },
        { name: 'Setup Evaluations', description: 'Cards showing evaluated trade setups with confidence score, risk level, entry zone, SL, TP, and R:R ratio.' },
        { name: 'Discipline & Risk Dashboard', description: 'Stats cards showing Discipline Score, Trades Today, Plan Adherence, and Consecutive Wins.' },
        { name: 'Mentor Performance', description: 'Footer showing Total Analyses, Approval Rate, Avg Win Rate, and Current Streak.' },
      ],
    },
    {
      id: 'discipline',
      name: 'Trading Plan & Rules',
      route: '/discipline',
      description: 'A trading plan manager with pre-trade checklist, strategy management, tags, and AI-powered plan analysis.',
      items: [
        { name: 'Pre-trade Checklist', description: 'Customizable checklist of rules to review before entering a trade. Items can be added, checked, or removed.' },
        { name: 'Tags Management', description: 'Create and manage tags that categorize your strategies for better organization.' },
        { name: 'Strategy Cards', description: 'Cards displaying each strategy with title, description, tags, entry zone, pairs, timeframe, and active/inactive toggle.' },
        { name: 'Add/Edit Strategy Modal', description: 'Form to create or edit strategies with fields for title, description, entry zone, timeframe, pairs, tags, and image upload.' },
        { name: 'AI Analyze Plan', description: 'Button to trigger AI analysis of your trading plan, returning a score (0-100), strengths, weaknesses, and suggestions.' },
        { name: 'Analysis Result Modal', description: 'Detailed analysis modal showing score circle, strengths, areas to improve, checklist suggestions, strategy suggestions, and missing elements.' },
      ],
    },
    {
      id: 'settings',
      name: 'Settings',
      route: '/settings',
      description: 'Central settings page with multiple sections: Broker Settings, AI Settings, Trading Settings, and Appearance.',
      items: [
        { name: 'Broker Settings', description: 'Connect your Capital.com broker by providing API Key, Email, Password, and selecting Account Type (All/Demo/Real).' },
        { name: 'AI Settings (Owner only)', description: 'Configure AI provider (Google Gemini or DeepSeek), API key, and manage user permissions.' },
        { name: 'User Permissions Table', description: 'Owner-only table listing all users with toggles for Auto-Execute and AI Trader access permissions.' },
        { name: 'Trading Settings', description: 'Configure AI Trader risk parameters (risk %, max trades/day, account) and AI Market Monitor settings.' },
        { name: 'Pair Picker', description: 'Search and select market pairs for the AI Market Monitor to watch. Supports custom pair names.' },
        { name: 'Appearance', description: 'Theme mode selector (Light/Dark/System) with a manual dark mode toggle.' },
        { name: 'Documentation Link', description: 'Link at the bottom of Trading Settings to open this documentation page.' },
      ],
    },
    {
      id: 'ai-trader',
      name: 'AI Trader',
      route: '/ai-trader',
      description: 'Automated AI trading dashboard with real-time market data, open positions, AI chat, and one-click trade execution.',
      items: [
        { name: 'Account Info Card', description: 'Shows account balance, available funds, today\'s P&L, max risk/trade, and trades remaining.' },
        { name: 'Market Watch', description: 'List of monitored pairs with real-time price, trend indication, and market status (open/closed).' },
        { name: 'Open Positions', description: 'Table of currently open positions with pair, direction, size, entry level, P&L, SL/TP, and close button.' },
        { name: 'Today\'s Trade Log', description: 'List of all AI trades executed today with time, pair, direction, size, and status.' },
        { name: 'Chat with AI Mentor', description: 'Chat interface to ask the AI to analyze markets and suggest trades.' },
        { name: 'Pair/Timeframe Selector', description: 'Dropdowns to select the trading pair and timeframe for analysis.' },
        { name: 'Suggested Trade Card', description: 'When AI suggests a trade, shows direction, entry zone, SL, TP, calculated size, risk amount, R:R ratio, and reasoning.' },
        { name: 'Trade Confirmation Dialog', description: 'Modal dialog to confirm trade execution, with warning for real accounts.' },
        { name: 'Execution Result', description: 'Status message showing success/failure of trade execution with deal reference and position ID.' },
        { name: 'Settings Panel', description: 'Collapsible panel to adjust risk %, max trades/day, and account (demo/real) on the fly.' },
      ],
    },
    {
      id: 'login',
      name: 'Login',
      route: '/login',
      description: 'User authentication page where existing users can log into their account.',
      items: [
        { name: 'Login Form', description: 'Form with username/email and password fields for user authentication.' },
        { name: 'Register Redirect', description: 'Link to navigate to the registration page for new users.' },
      ],
    },
    {
      id: 'register',
      name: 'Register',
      route: '/register',
      description: 'New user registration page where users can create an account to start using the trading journal.',
      items: [
        { name: 'Registration Form', description: 'Form with required fields to create a new user account (username, email, password).' },
        { name: 'Login Redirect', description: 'Link to navigate to the login page for existing users.' },
      ],
    },
    {
      id: 'navbar',
      name: 'Navigation Bar',
      route: '/navbar',
      description: 'Navigation bar component used across all pages to navigate between sections of the application.',
      items: [
        { name: 'Navbar Title', description: 'Displays the current page title in the navigation bar.' },
        { name: 'Navigation Links', description: 'Links to all main pages: Dashboard, Journal, Calendar, Trading Plan, Analytics, AI Trader, Settings.' },
        { name: 'Notification Bell', description: 'Icon showing notification count with a dropdown list of alerts from the AI Market Monitor.' },
        { name: 'User Dropdown', description: 'Menu with user profile info, settings link, and logout button.' },
      ],
    },
  ];

  /**
   * Check if a page is the last one in the list (to conditionally hide the divider)
   */
  isLastPage(page: any): boolean {
    return this.pages.indexOf(page) === this.pages.length - 1;
  }
}
