import assert from "node:assert/strict";
import {generateWeeklyGrid} from "../src/lib/timetable";
const grid=generateWeeklyGrid();
assert.equal(grid.length,70,"7 days × 10 hours");
assert.deepEqual(grid[0].slots,{T1:"A1",T2:"B1","L1/L2":"A2","L3/L4":"B2"});
assert.deepEqual(grid[1].slots,{T1:"A2",T2:"B2","L1/L2":"A1","L3/L4":"B1"});
assert.deepEqual(grid[8].slots,{T1:"S1",T2:"S2","L1/L2":"S3","L3/L4":"S4"});
assert.deepEqual(grid[9].slots,{T1:"S1",T2:"S2","L1/L2":"S3","L3/L4":"S4"});
const sunday=grid.filter(r=>r.day==="Sunday");
assert.deepEqual(sunday[0].slots,{T1:"C1",T2:"C2","L1/L2":"C3","L3/L4":"C4"});
assert.deepEqual(sunday[1].slots,{T1:"C3",T2:"C4","L1/L2":"C1","L3/L4":"C2"});
for(const row of grid.filter(r=>r.day!=="Sunday"&&r.hour<=7)){assert.match(row.slots.T1,/^A\d+$/);assert.match(row.slots.T2,/^B\d+$/);assert.match(row.slots["L1/L2"],/^A\d+$/);assert.match(row.slots["L3/L4"],/^B\d+$/);}
console.log("Timetable generator: 70 rows and Appendix B assertions passed.");
