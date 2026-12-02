use crate::{err, Result};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Item {
    pub id: Uuid,
    pub kind: String,
    pub parent_id: Option<Uuid>,
    pub root_id: Option<Uuid>,
    pub name: String,
    pub order: u32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Node {
    pub id: Uuid,
    pub tree_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub name: String,
    pub description: String,
    pub tags: Vec<String>,
    pub order: u32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Content {
    pub items: Vec<Item>,
    pub nodes: Vec<Node>,
}

pub fn name(value: &str) -> Result<String> {
    if value.contains(['\r', '\n', '\u{85}', '\u{2028}', '\u{2029}']) {
        return Err(err("名称只能占一行"));
    }
    let normalized: String = value
        .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        .nfc()
        .collect();
    if normalized.is_empty() {
        return Err(err("请输入名称"));
    }
    Ok(normalized)
}

fn assert_name(value: &str) -> Result<()> {
    if name(value)? != value {
        return Err(err("名称必须去除首尾空白并采用 Unicode NFC"));
    }
    Ok(())
}

fn acyclic(parents: &HashMap<Uuid, Option<Uuid>>) -> Result<()> {
    let mut checked = HashSet::new();
    let mut visiting = HashSet::new();
    for id in parents.keys() {
        let mut current = Some(*id);
        while let Some(id) = current {
            if checked.contains(&id) {
                break;
            }
            if !visiting.insert(id) {
                return Err(err("不能将对象移到自身后代中"));
            }
            current = parents.get(&id).copied().flatten();
        }
        checked.extend(visiting.drain());
    }
    Ok(())
}

pub fn validate(content: &Content) -> Result<()> {
    let items: HashMap<_, _> = content.items.iter().map(|item| (item.id, item)).collect();
    let nodes: HashMap<_, _> = content.nodes.iter().map(|node| (node.id, node)).collect();
    if items.len() != content.items.len() || nodes.len() != content.nodes.len() {
        return Err(err("存在重复对象 ID"));
    }
    let mut item_names = HashSet::new();
    let mut item_orders = HashSet::new();
    let mut item_parents = HashMap::new();
    for item in &content.items {
        assert_name(&item.name)?;
        if !item_names.insert((item.parent_id, item.kind.as_str(), item.name.as_str())) {
            return Err(err(format!("目标目录中已有同类对象「{}」", item.name)));
        }
        if !item_orders.insert((item.parent_id, item.order)) {
            return Err(err("目录排序重复"));
        }
        if let Some(parent) = item.parent_id {
            if !items.get(&parent).is_some_and(|p| p.kind == "folder") {
                return Err(err("目标目录不存在"));
            }
        }
        match (item.kind.as_str(), item.root_id) {
            ("folder", None) => {}
            ("tree", Some(root_id))
                if nodes.get(&root_id).is_some_and(|root| {
                    root.tree_id == item.id && root.parent_id.is_none() && root.name == item.name
                }) => {}
            _ => return Err(err("知识树根节点不一致")),
        }
        item_parents.insert(item.id, item.parent_id);
    }
    acyclic(&item_parents)?;

    let mut node_names = HashSet::new();
    let mut node_orders = HashSet::new();
    let mut node_parents = HashMap::new();
    for node in &content.nodes {
        assert_name(&node.name)?;
        let mut tags = HashSet::new();
        for tag in &node.tags {
            assert_name(tag)?;
            if !tags.insert(tag) {
                return Err(err(format!("节点「{}」中存在同名标签", node.name)));
            }
        }
        let tree = items
            .get(&node.tree_id)
            .filter(|tree| tree.kind == "tree")
            .ok_or_else(|| err("知识树不存在"))?;
        if let Some(parent) = node.parent_id {
            if !nodes
                .get(&parent)
                .is_some_and(|p| p.tree_id == node.tree_id)
            {
                return Err(err("节点的父节点不存在或归属不一致"));
            }
        } else if tree.root_id != Some(node.id) {
            return Err(err("一棵知识树只能有一个根节点"));
        }
        if !node_names.insert((node.tree_id, node.parent_id, node.name.as_str())) {
            return Err(err(format!("同一级已有节点「{}」", node.name)));
        }
        if !node_orders.insert((node.tree_id, node.parent_id, node.order)) {
            return Err(err("节点排序重复"));
        }
        node_parents.insert(node.id, node.parent_id);
    }
    acyclic(&node_parents)
}

const SCHEMA: &str = "
    PRAGMA user_version=1;
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE item(
        id TEXT PRIMARY KEY, parent TEXT REFERENCES item DEFERRABLE INITIALLY DEFERRED,
        kind TEXT NOT NULL CHECK(kind IN ('folder','tree')), name TEXT NOT NULL,
        pos INTEGER NOT NULL, root TEXT REFERENCES node DEFERRABLE INITIALLY DEFERRED,
        body TEXT NOT NULL, CHECK((kind='tree')=(root IS NOT NULL))
    );
    CREATE UNIQUE INDEX item_name ON item(COALESCE(parent,''),kind,name);
    CREATE UNIQUE INDEX item_order ON item(COALESCE(parent,''),pos);
    CREATE INDEX item_parent ON item(parent);
    CREATE INDEX item_root ON item(root);
    CREATE TABLE node(
        id TEXT PRIMARY KEY, tree TEXT NOT NULL REFERENCES item DEFERRABLE INITIALLY DEFERRED,
        parent TEXT REFERENCES node DEFERRABLE INITIALLY DEFERRED,
        name TEXT NOT NULL, pos INTEGER NOT NULL, body TEXT NOT NULL
    );
    CREATE UNIQUE INDEX node_name ON node(tree,COALESCE(parent,''),name);
    CREATE UNIQUE INDEX node_order ON node(tree,COALESCE(parent,''),pos);
    CREATE INDEX node_parent ON node(parent);
    CREATE TABLE tag(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE node_tag(node TEXT REFERENCES node DEFERRABLE INITIALLY DEFERRED,
                         tag TEXT REFERENCES tag DEFERRABLE INITIALLY DEFERRED,
                         pos INTEGER NOT NULL, PRIMARY KEY(node,tag), UNIQUE(node,pos));
    CREATE INDEX node_tag_tag ON node_tag(tag);
";

pub fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.execute_batch(
        "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE;",
    )?;
    Ok(conn)
}

pub fn create(path: &Path, id: Uuid) -> Result<Connection> {
    let mut conn = Connection::open(path)?;
    conn.execute_batch(
        "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE;",
    )?;
    let tx = conn.transaction()?;
    tx.execute_batch(SCHEMA)?;
    tx.execute(
        "INSERT INTO meta VALUES ('workspace',?1), ('revision',?2), ('initial_revision',?2)",
        (id.to_string(), Uuid::new_v4().to_string()),
    )?;
    tx.commit()?;
    Ok(conn)
}

pub fn revision(conn: &Connection) -> Result<String> {
    Ok(
        conn.query_row("SELECT value FROM meta WHERE key='revision'", [], |row| {
            row.get(0)
        })?,
    )
}

pub fn has_commits(conn: &Connection, revision: &str) -> Result<bool> {
    Ok(!conn
        .prepare("SELECT 1 FROM meta WHERE key='initial_revision' AND value=?1")?
        .exists([revision])?)
}

pub fn verify(path: &Path, id: Uuid) -> Result<String> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    inspect(&conn, id)?;
    revision(&conn)
}

// Called only for active data after acquiring the lock and settling recovery.
pub fn prepare_active(path: &Path, id: Uuid) -> Result<String> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    inspect(&conn, id)?;
    if conn
        .prepare("SELECT 1 FROM meta WHERE key='revision'")?
        .exists([])?
    {
        return revision(&conn);
    }
    drop(conn);
    let conn = open(path)?;
    let revision = Uuid::new_v4().to_string();
    conn.execute("INSERT INTO meta VALUES ('revision',?1)", [&revision])?;
    Ok(revision)
}

fn inspect(conn: &Connection, id: Uuid) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version != 1 {
        return Err(err(format!("数据库版本 {version} 不兼容")));
    }
    let workspace: String =
        conn.query_row("SELECT value FROM meta WHERE key='workspace'", [], |row| {
            row.get(0)
        })?;
    let integrity: String = conn.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    let violations: bool = conn.prepare("PRAGMA foreign_key_check")?.exists([])?;
    if workspace != id.to_string() || integrity != "ok" || violations {
        return Err(err("数据库身份或完整性校验失败"));
    }
    validate(&read(conn)?)
}

pub fn read(conn: &Connection) -> Result<Content> {
    fn objects<T: serde::de::DeserializeOwned>(conn: &Connection, sql: &str) -> Result<Vec<T>> {
        let mut statement = conn.prepare(sql)?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }
    Ok(Content {
        items: objects(conn, "SELECT body FROM item ORDER BY pos, id")?,
        nodes: objects(conn, "SELECT body FROM node ORDER BY pos, id")?,
    })
}

pub fn write(conn: &mut Connection, content: Content, expected: &str) -> Result<String> {
    validate(&content)?;
    let tx = conn.transaction()?;
    if revision(&tx)? != expected {
        return Err(err("保存基线已改变，请重新打开工作区"));
    }

    // A command may affect several parent/sort keys. Remove only changed rows before
    // inserting replacements so a rename or reorder cannot hit transient uniqueness conflicts.
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS incoming_item(id TEXT PRIMARY KEY, body TEXT);
                      CREATE TEMP TABLE IF NOT EXISTS incoming_node(id TEXT PRIMARY KEY, body TEXT);
                      DELETE FROM incoming_item; DELETE FROM incoming_node;",
    )?;
    let item_rows = content
        .items
        .iter()
        .map(serde_json::to_string)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let node_rows = content
        .nodes
        .iter()
        .map(serde_json::to_string)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    {
        let mut stage_item = tx.prepare("INSERT INTO incoming_item VALUES(?1,?2)")?;
        let mut stage_node = tx.prepare("INSERT INTO incoming_node VALUES(?1,?2)")?;
        for (item, body) in content.items.iter().zip(&item_rows) {
            stage_item.execute((item.id.to_string(), body))?;
        }
        for (node, body) in content.nodes.iter().zip(&node_rows) {
            stage_node.execute((node.id.to_string(), body))?;
        }
    }
    tx.execute_batch("DELETE FROM node_tag WHERE node NOT IN (SELECT n.id FROM node n JOIN incoming_node i ON n.id=i.id AND n.body=i.body);
                      DELETE FROM node WHERE NOT EXISTS(SELECT 1 FROM incoming_node i WHERE i.id=node.id AND i.body=node.body);
                      DELETE FROM item WHERE NOT EXISTS(SELECT 1 FROM incoming_item i WHERE i.id=item.id AND i.body=item.body);")?;
    {
        let mut put_item =
            tx.prepare("INSERT INTO item VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(id) DO NOTHING")?;
        let mut put_node =
            tx.prepare("INSERT INTO node VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(id) DO NOTHING")?;
        let mut tag = tx.prepare("INSERT INTO tag VALUES(?1,?2) ON CONFLICT(name) DO NOTHING")?;
        let mut link = tx.prepare("INSERT INTO node_tag SELECT ?1,id,?2 FROM tag WHERE name=?3")?;
        for (item, body) in content.items.iter().zip(&item_rows) {
            put_item.execute((
                item.id.to_string(),
                item.parent_id.map(|id| id.to_string()),
                &item.kind,
                &item.name,
                item.order,
                item.root_id.map(|id| id.to_string()),
                body,
            ))?;
        }
        for (node, body) in content.nodes.iter().zip(&node_rows) {
            let id = node.id.to_string();
            let inserted = put_node.execute((
                &id,
                node.tree_id.to_string(),
                node.parent_id.map(|id| id.to_string()),
                &node.name,
                node.order,
                body,
            ))?;
            if inserted > 0 {
                for (pos, label) in node.tags.iter().enumerate() {
                    tag.execute((Uuid::new_v4().to_string(), label))?;
                    link.execute((&id, pos, label))?;
                }
            }
        }
    }
    let new_revision = Uuid::new_v4().to_string();
    tx.execute(
        "UPDATE meta SET value=?1 WHERE key='revision'",
        [&new_revision],
    )?;
    tx.commit()?;
    Ok(new_revision)
}
