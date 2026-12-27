const navigation = require('../config/navigation.json');
const adminOnlyPaths = new Set(navigation.routes.filter(route => route.adminOnly).map(route => route.path));
const assignableRoutes = navigation.routes.filter(route => !route.adminOnly);

// Existing accounts may still have grants from an earlier “select all”.
function filterUserRoutes(user) {
 const routes = Array.isArray(user.routes) ? user.routes : [];
 return user.role === 'admin' ? routes : routes.filter(path => !adminOnlyPaths.has(path));
}

function canAccessPage(user, path) {
 const route=navigation.routes.find(r=>r.path===path);
 if(!user||!route) return false;
 if(user.role==='admin') return true;
 if(route.adminOnly) return false;
 return Array.isArray(user.routes)&&user.routes.includes(path)&&(!route.requiredKeyword||user.keywords?.includes(route.requiredKeyword));
}
module.exports={canAccessPage,availableRoutes:navigation.routes,assignableRoutes,filterUserRoutes};
