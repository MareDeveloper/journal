import axios from 'axios';
import 'dotenv/config';

const CAPITAL_API_DEMO_URL = process.env.CAPITAL_DEMO_URL + 'api/v1';
const EXTERNAL_ID = '125011493094947';

async function query() {
    try {
        console.log(`Authenticating...`);
        const response = await axios.post(`${CAPITAL_API_DEMO_URL}/session`, {
            identifier: process.env.CAPITAL_API_IDENTIFIER,
            password: process.env.CAPITAL_API_PASSWORD
        }, {
            headers: {
                'X-CAP-API-KEY': process.env.CAPITAL_API_KEY,
                'Content-Type': 'application/json'
            }
        });

        const securityToken = response.headers['x-security-token'];
        const cstToken = response.headers['cst'];

        const apiClient = axios.create({
            baseURL: CAPITAL_API_DEMO_URL,
            headers: {
                'X-CAP-API-KEY': process.env.CAPITAL_API_KEY,
                'Content-Type': 'application/json',
                'X-SECURITY-TOKEN': securityToken,
                'CST': cstToken
            }
        });

        const formatDate = (date) => date.toISOString().split('.')[0];
        
        // Try to find it in transactions first.
        // Since we don't know the date, we'll try a wide range if the API allows.
        const toDate = new Date();
        const fromDate = new Date();
        fromDate.setDate(fromDate.getDate() - 30); // Try last 30 days

        console.log(`Searching for transaction ${EXTERNAL_ID} in range ${formatDate(fromDate)} to ${formatDate(toDate)}...`);
        
        const resTransactions = await apiClient.get('/history/transactions', {
            params: { 
                from: formatDate(fromDate), 
                to: formatDate(toDate), 
                type: 'TRADE' 
            }
        });

        const transactions = resTransactions.data.transactions || [];
        const found = transactions.find(t => t.reference === EXTERNAL_ID);

        if (found) {
            console.log("Transaction found:");
            console.log(JSON.stringify(found, null, 2));

            if (found.dealId) {
                console.log(`\nFetching activities for dealId: ${found.dealId}...`);
                // Activity might be around the transaction date
                const transDate = new Date(found.dateUtc || found.date);
                const actFromDate = new Date(transDate.getTime() - 7 * 24 * 60 * 60 * 1000); // -7 days
                const actToDate = new Date(transDate.getTime() + 1 * 60 * 60 * 1000); // +1 hour

                const activityRes = await apiClient.get('/history/activity', {
                    params: { 
                        from: formatDate(actFromDate), 
                        to: formatDate(actToDate), 
                        dealId: found.dealId, 
                        detailed: true 
                    }
                });
                console.log("Activities:");
                console.log(JSON.stringify(activityRes.data.activities, null, 2));
            }
        } else {
            console.log("Transaction not found in the last 30 days.");
            // Maybe it's a dealId itself?
            console.log(`\nTrying to fetch activity assuming ${EXTERNAL_ID} might be a dealId...`);
            try {
                const activityRes = await apiClient.get('/history/activity', {
                    params: { 
                        from: formatDate(fromDate), 
                        to: formatDate(toDate), 
                        dealId: EXTERNAL_ID, 
                        detailed: true 
                    }
                });
                if (activityRes.data.activities && activityRes.data.activities.length > 0) {
                    console.log("Found activities using as dealId:");
                    console.log(JSON.stringify(activityRes.data.activities, null, 2));
                } else {
                    console.log("No activities found for this ID as dealId either.");
                }
            } catch (e) {
                console.log("Error querying as dealId:", e.response?.data || e.message);
            }
        }

    } catch (err) {
        console.error("Error:", err.response ? err.response.data : err.message);
    }
}

query();
