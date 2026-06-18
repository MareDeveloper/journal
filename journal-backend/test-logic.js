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

        const apiClient = axios.create({
            baseURL: CAPITAL_API_DEMO_URL,
            headers: {
                'X-CAP-API-KEY': process.env.CAPITAL_API_KEY,
                'Content-Type': 'application/json',
                'X-SECURITY-TOKEN': response.headers['x-security-token'],
                'CST': response.headers['cst']
            }
        });

        const formatDate = (date) => date.toISOString().split('.')[0];
        
        const transDateString = "2026-04-14T10:57:40.446Z";
        const transDate = new Date(transDateString);
        
        // 3 days range without dealId
        const actFromDate = new Date(transDate.getTime() - 72 * 60 * 60 * 1000);
        const actToDate = new Date(transDate.getTime() + 1 * 60 * 60 * 1000); 
        
        try {
            const res = await apiClient.get('/history/activity', {
                params: { 
                    from: formatDate(actFromDate), 
                    to: formatDate(actToDate), 
                    detailed: true
                }
            });
            console.log(`Range of 72 hours WITHOUT dealId works! Found ${res.data.activities.length} activities.`);
            
            const dealId = '00007090-0055-311e-0000-000081185bf2';
            const dealActivities = res.data.activities.filter(a => a.dealId === dealId);
            console.log(`Found ${dealActivities.length} activities for our deal in the global list.`);
        } catch (err) {
            console.log(`Range of 72 hours WITHOUT dealId FAILS:`, err.response?.data);
        }
    } catch (err) {
        console.error("Error:", err.message);
    }
}
test();
