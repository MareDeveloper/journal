import axios from 'axios';
import 'dotenv/config';

async function test() {
    const res = await axios.post(`http://127.0.0.1:1337/api/auth/local`, {
        identifier: process.env.JOURNAL_USER_EMAIL,
        password: process.env.JOURNAL_USER_PASSWORD
    });
    const token = res.data.jwt;
    
    // First let's get the trades
    const tradesRes = await axios.get(`http://127.0.0.1:1337/api/trades?populate=*`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    
    if (tradesRes.data.data.length > 0) {
        const trade = tradesRes.data.data[0];
        console.log("Trade documentId:", trade.documentId, "id:", trade.id);
        
        try {
            // Try PUT with documentId
            const putRes = await axios.put(`http://127.0.0.1:1337/api/trades/${trade.documentId}`, {
                data: {
                    mistakes: "testing PUT with documentId"
                }
            }, {
                headers: { Authorization: `Bearer ${token}` }
            });
            console.log("PUT with documentId successful!");
        } catch(err) {
            console.log("PUT with documentId failed:", err.response?.status);
        }
        
        try {
            // Try PUT with numeric id
            const putRes2 = await axios.put(`http://127.0.0.1:1337/api/trades/${trade.id}`, {
                data: {
                    mistakes: "testing PUT with numeric id"
                }
            }, {
                headers: { Authorization: `Bearer ${token}` }
            });
            console.log("PUT with numeric id successful!");
        } catch(err) {
            console.log("PUT with numeric id failed:", err.response?.status, err.response?.data?.error);
        }
    }
}
test();
