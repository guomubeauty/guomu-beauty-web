-- 果沐美學 D1 資料庫（guomu-beauty-db）
CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, cat TEXT, code TEXT, name TEXT, price INTEGER, desc TEXT, active INTEGER DEFAULT 1, sort INTEGER DEFAULT 99);
CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, name TEXT, phone TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, customer TEXT, item TEXT, amount INTEGER DEFAULT 0, when_at TEXT, slot_date TEXT, slot_time TEXT, status TEXT DEFAULT '待確認', note TEXT, phone TEXT, items_json TEXT, created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_orders_slot ON orders(slot_date, slot_time, status);
CREATE TABLE IF NOT EXISTS promos (id TEXT PRIMARY KEY,title TEXT,big TEXT,content TEXT,month TEXT,start_date TEXT,end_date TEXT,image_text TEXT,active INTEGER DEFAULT 1,sort INTEGER DEFAULT 99);
-- 會員（預留，尚未啟用；不影響現有功能）
CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, customer_id TEXT, name TEXT, phone TEXT, line_user_id TEXT, level TEXT DEFAULT '一般會員', points INTEGER DEFAULT 0, stored_balance INTEGER DEFAULT 0, remaining_sessions INTEGER DEFAULT 0, joined_at TEXT, expires_at TEXT, sessions_expires_at TEXT, status TEXT DEFAULT 'active', note TEXT, created_at TEXT, updated_at TEXT);
CREATE INDEX IF NOT EXISTS idx_members_phone ON members(phone);
CREATE TABLE IF NOT EXISTS member_transactions (id TEXT PRIMARY KEY, member_id TEXT, type TEXT, points_delta INTEGER DEFAULT 0, amount_delta INTEGER DEFAULT 0, sessions_delta INTEGER DEFAULT 0, order_id TEXT, note TEXT, created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_member_tx_member ON member_transactions(member_id, created_at);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
INSERT OR IGNORE INTO items (id,cat,code,name,price,desc,active,sort) VALUES
('i1','7D全緯度基因槍系列','T1','天然草本精華液',1500,'改善暗沉蠟黃，幫助營養吸收，氣色更明亮',1,1),
('i2','7D全緯度基因槍系列','T2','撫平柔順精華液',2000,'細緻彈潤，輪廓線條更俐落',1,2),
('i3','7D全緯度基因槍系列','T3','藍鑽緊緻精華液',3000,'拉提緊緻感，修護保濕',1,3),
('i4','7D全緯度基因槍系列','T4','逆齡時光精華液（童顏）',5000,'澎潤透亮，改善蠟黃疲態',1,4),
('i5','7D全緯度基因槍系列','T5','修復活膚精華液',1500,'深層保濕，修護角質層屏障',1,5),
('i6','7D全緯度基因槍系列','T6','煥顏瑩亮精華液',2000,'針對乾燥、粗糙、暗沉與痘痘肌調理',1,6),
('i7','7D全緯度基因槍系列','T7','緊緻精華液',1500,'緊緻肌膚，提升輪廓線條',1,7),
('i8','精選課程搭配','課程1','小臉管理',NULL,'T1＋T2 搭配',1,8),
('i9','精選課程搭配','課程2','拉提緊緻',NULL,'T1＋T3 搭配',1,9),
('i10','精選課程搭配','課程3','澎潤童顏',NULL,'T1＋T4 搭配',1,10),
('i11','精選課程搭配','課程4','女神全套',NULL,'T1＋T3＋T4 搭配',1,11),
('i12','精選課程搭配','課程5','頭皮養護',NULL,'T8A＋T8B 搭配',1,12),
('i13','精選課程搭配','課程6','抗痘淨膚',NULL,'T6 調理',1,13),
('i14','精選課程搭配','課程7','日常保養',NULL,'T1＋T10 搭配',1,14),
('i15','頭皮養護系列','T8A','頭皮保養',3000,'修復頭皮健康，深層養護',1,15),
('i16','頭皮養護系列','T8B','茁壯髮根',3000,'茁壯細髮，強健髮根',1,16),
('i17','水光保濕系列','T9','日本小分子玻尿酸精華液',1500,'瞬間膨潤，深層補水',1,17),
('i18','水光保濕系列','T10','法國胎盤素精華液',1500,'保濕、緊緻、修復感',1,18),
('i19','RICA熱蠟除毛','','腋下除毛',500,'上半身除毛 · 新手入門推薦',1,19),
('i20','RICA熱蠟除毛','','腹部除毛',800,'上半身除毛',1,20),
('i21','RICA熱蠟除毛','','手指頭除毛',200,'上半身除毛',1,21),
('i22','RICA熱蠟除毛','','前手臂除毛',800,'上半身除毛',1,22),
('i23','RICA熱蠟除毛','','全手除毛（含手指／手背）',1300,'上半身除毛',1,23),
('i24','RICA熱蠟除毛','','腳趾頭除毛',200,'下半身除毛',1,24),
('i25','RICA熱蠟除毛','','大腿除毛',1000,'下半身除毛',1,25),
('i26','RICA熱蠟除毛','','小腿除毛',1000,'下半身除毛 · 絲滑曲線，不留小黑頭',1,26),
('i27','RICA熱蠟除毛','','全腿除毛（含腳趾／腳背）',1600,'下半身除毛',1,27),
('i28','RICA熱蠟除毛','','唇周除毛',250,'臉部除毛',1,28),
('i29','RICA熱蠟除毛','','比基尼式除毛',1500,'私密處除毛',1,29),
('i30','RICA熱蠟除毛','','巴西式全除（V.I.O）',2200,'私密處全除 · 新客 85 折，私密室女技師操作',1,30),
('i31','RICA熱蠟除毛','','O 字部位除毛',600,'私密處除毛',1,31),
('i32','RICA熱蠟除毛','','孕婦除毛',NULL,'孕媽咪專屬舒適姿勢，先告知孕週諮詢',1,32),
('i33','奈米霧唇','','奈米霧唇',6600,'含 3 個月內補色乙次，矯正唇色不加價',1,33),
('i34','科技育髮','','科技育髮',3980,'每次價格 · 先評估頭皮與毛囊狀況，再規劃療程節奏',1,34);
