
// Kill port script
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);
const port = process.env.PORT || 3000;

try {
  // Windows: find process using port and kill it
  const { stdout } = await execAsync(`netstat -ano | findstr :${port}`);
  const lines = stdout.trim().split('\n');
  
  const pids = new Set();
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length > 0) {
      const pid = parts[parts.length - 1];
      if (pid && !isNaN(pid)) {
        pids.add(pid);
      }
    }
  }
  
  if (pids.size > 0) {
    console.log(`🔪 Killing processes on port ${port}...`);
    for (const pid of pids) {
      try {
        await execAsync(`taskkill /PID ${pid} /F`);
        console.log(`   ✅ Killed PID ${pid}`);
      } catch (err) {
        // Process might already be dead
      }
    }
    console.log(`✅ Port ${port} is now free`);
  } else {
    console.log(`✅ Port ${port} is already free`);
  }
} catch (error) {
  // Port might not be in use
  console.log(`✅ Port ${port} is free`);
}

