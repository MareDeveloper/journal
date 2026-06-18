import axios from 'axios';
import 'dotenv/config';

const CAPITAL_API_DEMO_URL = process.env.CAPITAL_DEMO_URL + 'api/v1';

async function test() {
    try {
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
        
        const dealId = '00007090-0055-311e-0000-000081185bf2';
        const transDateUtc = new Date("2026-04-14T10:57:40.446Z");

        const fromDate = new Date(transDateUtc.getTime() - 2 * 60 * 60 * 1000); // -2 hours
        const toDate = new Date(transDateUtc.getTime() + 2 * 60 * 60 * 1000); // +2 hours

        const formatDate = (date) => date.toISOString().split('.')[0];
        
        console.log("Fetching activity with 4-hour window around close time...");
        const activityRes = await apiClient.get(`/history/activity`, {
            params: {
                dealId: dealId,
                from: formatDate(fromDate), 
                to: formatDate(toDate),
                detailed: true
            }
        });

        console.log("Activities:", JSON.stringify(activityRes.data.activities, null, 2));
    } catch (err) {
        console.error("Error fetching:", err.response ? err.response.data : err.message);
    }
}

test();
