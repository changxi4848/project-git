const path=require('path');
const RES=require('../desktop/resources');
const DATA=path.resolve(__dirname,'..','data');
const repo=RES.makeRepo(RES.createLocalStorage(DATA, path.join(DATA,'files')));
const r=repo.snapshot();
console.log('snapshot:', JSON.stringify(r));
