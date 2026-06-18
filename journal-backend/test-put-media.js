import axios from 'axios';
import 'dotenv/config';

async function test() {
    const res = await axios.post(`http://127.0.0.1:1337/api/auth/local`, {
        identifier: process.env.JOURNAL_USER_EMAIL,
        password: process.env.JOURNAL_USER_PASSWORD
    });
    const token = res.data.jwt;
    
    const fileRes = await axios.get(`http://127.0.0.1:1337/api/upload/files`, { headers: { Authorization: `Bearer ${token}` } });
    const file = fileRes.data[0];
    
    const tradesRes = await axios.get(`http://127.0.0.1:1337/api/trades`, { headers: { Authorization: `Bearer ${token}` } });
    const trade = tradesRes.data.data[0];
    
    if (file && trade) {
        try {
            await axios.put(`http://127.0.0.1:1337/api/trades/${trade.documentId}`, {
                data: {
                    screenshots: file.documentId // Trying documentId
                }
            }, { headers: { Authorization: `Bearer ${token}` } });
            console.log("PUT successful with documentId");
        } catch(err) {
            console.log("PUT documentId failed:", JSON.stringify(err.response?.data?.error, null, 2));
        }

        try {
            await axios.put(`http://127.0.0.1:1337/api/trades/${trade.documentId}`, {
                data: {
                    screenshots: file.id // Trying id
                }
            }, { headers: { Authorization: `Bearer ${token}` } });
            console.log("PUT successful with id");
        } catch(err) {
            console.log("PUT id failed:", JSON.stringify(err.response?.data?.error, null, 2));
        }
    }
}
test();
