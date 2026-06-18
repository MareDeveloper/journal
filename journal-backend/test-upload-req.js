import axios from 'axios';
import FormData from 'form-data';
import fs from 'fs';
import 'dotenv/config';

async function test() {
    const res = await axios.post(`http://127.0.0.1:1337/api/auth/local`, {
        identifier: process.env.JOURNAL_USER_EMAIL,
        password: process.env.JOURNAL_USER_PASSWORD
    });
    const token = res.data.jwt;
    
    const formData = new FormData();
    formData.append('files', fs.createReadStream('favicon.png'));
    
    try {
        const uploadRes = await axios.post(`http://127.0.0.1:1337/api/upload`, formData, {
            headers: { Authorization: `Bearer ${token}` }
        });
        console.log("Upload response:", uploadRes.data[0].id, uploadRes.data[0].documentId);
    } catch(err) {
        console.log("Upload failed:", err.response?.data);
    }
}
test();
