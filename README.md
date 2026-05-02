<h2>AI-Powered Trading Journal</h2>

<p>
  A professional-grade, full-stack application designed to automate trade tracking, analyze performance, and provide AI-driven psychological insights for disciplined traders. This tool bridges the gap between technical data and the psychological aspects of swing trading, day trading or any other trading strategy.
</p>

<h2>Overview</h2>

<p>This journal is built for traders who prioritize risk management and continuous improvement. It doesn't just log numbers; it captures the "why" behind every trade, integrating automated data synchronization with AI-powered analysis to help identify emotional patterns and strategic leaks.
</p>

<h2>Key Features</h2>

<li>Automated Trade Synchronization: Seamlessly syncs trade data via the Capital.com API but not limited to this broker.</li>

<li>AI Trade Review: Leverages the Gemini API to provide objective, concise reviews of trades, highlighting strengths and emotional inconsistencies.</li>

<li>Psychological Tracking: Includes a dedicated system for logging Pre-Trade and Post-Trade emotions to analyze the impact of psychology on performance.</li>

<li>Visual Documentation: Supports screenshot uploads for technical chart analysis.</li>

<li>Performance Metrics: Tracks PnL, pip counts, entry/exit prices, and specific trade tags (e.g., "Swing," "Breakout").</li>

<li>Clean Architecture: Built with maintainability in mind, utilizing a headless CMS for content management and Angular for a reactive frontend.</li>

<h2>Tech Stack</h2>

<h3>Frontend</h3>

<li>Angular: A robust framework for the reactive user interface.</li>
<li>SCSS: For professional, modular styling.</li>
<li>RxJS: Managing asynchronous data streams and API interactions.</li>

<h3>Backend</h3>

<li>Strapi v5: A cutting-edge Headless CMS for flexible content modeling and API management.</li>
<li>PostgreSQL: The reliable relational database for storing trade logs and metadata.</li>

<h3>AI & Integration</h3>

<li>Gemini API: Powers the "AI Mentor" for trade analysis and post-trade reflection.</li>
<li>Capital.com API: Used for real-time trade data synchronization.</li>

<h2>Prerequisites</h2>

<li>Node.js (v18 or higher)</li>
<li>Angular CLI</li>
<li>Strapi v5</li>
<li>PostgreSQL instance</li>
<li>API Keys: Gemini API and Capital.com API</li>

<h2>Installation & Setup</h2>

<p>1. Clone the repository</p>
<code>
git clone https://github.com/MareDeveloper/journal.git
cd journal
</code>
<br />

<p>2. Backend Setup (Strapi)</p>
<code>
cd journal-backend
npm install
# Configure your .env file with database and API credentials
npm run develop
</code>
<br />

<p>3. Frontend Setup (Angular)</p>
<code>
cd journal-frontend
npm install
ng serve
</code>
<br />

<h2>Core Logic</h2>

<p>The application follows a strict 1% risk management rule and focuses on Swing Trading and Day Trading strategies using EMAs or any other rules, Trend, and Price Action. The architecture is designed to minimize manual input, allowing the trader to focus on high-quality reflection rather than data entry.</p>

<h3>Author: MareDeveloper</h3>
<h3>Project Status: <b>Active Development</b></h3>
<h3>Active functionalites: </h3>
<li>Dashboard</li>
<li>Journal (List and Calendar) with trades</li>
<li>Trade details page</li>

<p>With current features, Trader is ready for journaling his trades and use AI mentor. User must have Gemini or other AI API to be able to use AI mentor feature.</p>

<b>More functionalities soon!</b>

<h2>Examples</h2>

<b>1 Dashborad Top part</b>

<img width="2878" height="1416" alt="image" src="https://github.com/user-attachments/assets/43477bb6-64e4-4507-bf2a-e42d26b5d53c" />

<br />

<b>2 Dashborad Tags and profit timeline</b>

<img width="2878" height="1416" alt="image" src="https://github.com/user-attachments/assets/fe21f785-64ef-442b-8b4b-095377335e96" />

<br />

<b>3 List of trades</b>

<img width="2878" height="1416" alt="image" src="https://github.com/user-attachments/assets/ba1b35df-5465-4f4b-8337-4444913f489b" />

<br />

<b>Trades in calendar view</b>

<img width="2878" height="1416" alt="image" src="https://github.com/user-attachments/assets/18212920-f3b9-463d-8d34-de50676124f4" />

<br />

<b>Trade Details page (update trade) top part</b>

<img width="2878" height="1416" alt="image" src="https://github.com/user-attachments/assets/fbc31fd5-e255-4a69-b748-d27c317abb87" />

<br />

<b>Trade Details page (update trade) bottom part</b>

<img width="2878" height="1432" alt="image" src="https://github.com/user-attachments/assets/e9a7550c-84bf-4e5f-8365-f7a9a8504693" />






