---
title: "Keycloak 入门：从 LDAP、OIDC 到企业统一身份认证体系"
date: 2026-12-14 15:10:00
categories: 后端
tags: [Keycloak, LDAP, OIDC, 架构设计]
description: "员工登录 Agent 平台和 Agent A 调用 Agent B，各自需要证明谁的身份？从企业用户目录讲起，沿着一次 OIDC 登录，理解 Keycloak、LDAP、OAuth 2.0、JWT 与 RBAC 的分工。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
verbatim_markdown: true
---
# Keycloak 入门：从 LDAP、OIDC 到企业统一身份认证体系

## 一、为什么需要 Keycloak？

假设我们正在开发一个企业级 Agent 平台，平台包含多个独立的业务系统：

- Agent 管理平台
- 模型管理平台
- 训练任务平台
- 数据管理平台
- GitLab
- Grafana

这些系统都需要用户登录，也需要判断用户具有什么权限。

最简单的做法是每个系统自己实现一套用户认证机制：

```text
Agent 平台
  └── 用户名、密码、登录、Token

模型管理平台
  └── 用户名、密码、登录、Token

训练平台
  └── 用户名、密码、登录、Token

GitLab
  └── 用户名、密码、登录、Token
```

但这种方式存在很多问题：

1. 用户需要在不同系统中分别注册账号。
2. 修改密码需要在多个系统中操作。
3. 员工离职后，需要在每个系统中禁用账号。
4. 每个系统都要独立实现登录、认证和 Token 管理。
5. 不同系统的身份信息和权限可能不一致。

我们希望实现一种机制：

**用户只需要登录一次，就可以访问多个业务系统，并且所有系统使用统一的用户身份和认证体系。**

这就是企业统一身份认证（Identity and Access Management，IAM）要解决的问题。

Keycloak 就是一个可以帮助我们实现这套体系的开源 IAM 平台。

它可以统一管理用户、认证、登录会话、角色和权限，并通过标准协议向业务系统提供身份认证能力。

官网：https://www.keycloak.org/

---

## 二、先理解整个身份认证体系

在理解 Keycloak 之前，需要先认识几个相关技术：

| 技术 | 本质 | 主要解决的问题 |
|---|---|---|
| LDAP | 目录访问协议 | 如何查询和管理用户目录 |
| Active Directory | 企业目录服务 | 如何管理企业用户、计算机和组织 |
| OAuth 2.0 | 授权框架 | 一个应用可以访问哪些资源 |
| OIDC | 身份认证协议 | 当前用户是谁 |
| JWT | Token 格式 | 如何携带和传递身份、授权声明 |
| SAML | 身份联合协议 | 不同系统之间如何传递认证结果 |
| RBAC | 权限控制模型 | 不同角色具有什么权限 |
| SCIM | 用户生命周期管理协议 | 如何跨系统创建、修改和禁用用户 |

这些技术并不是互相替代的关系，而是处于不同层次。

### 2.1 LDAP：用户目录

LDAP 全称 Lightweight Directory Access Protocol，即轻量级目录访问协议。

它主要用于访问和管理目录服务中的数据。

例如，公司有 1000 名员工：

```text
公司用户目录
│
├── 研发部
│   ├── 张三
│   ├── 李四
│   └── 王五
│
├── 算法部
│   ├── 赵六
│   └── 孙七
│
└── 运维部
    ├── 周八
    └── 吴九
```

LDAP 可以保存和查询：

- 用户名
- 姓名
- 邮箱
- 部门
- 用户组
- 用户属性

LDAP 使用树形结构组织数据，而不是传统的二维表。

例如：

```text
dc=company,dc=com
│
├── ou=Engineering
│   ├── uid=zhangsan
│   └── uid=lisi
│
└── ou=Operations
    └── uid=wangwu
```

其中：

| 字段 | 含义 |
|---|---|
| dc | Domain Component，域组件 |
| ou | Organizational Unit，组织单元 |
| cn | Common Name，通用名称 |
| uid | User ID，用户标识 |
| dn | Distinguished Name，目录条目的完整唯一名称 |

例如：

```text
uid=zhangsan,ou=Engineering,dc=company,dc=com
```

这就是一个 DN。

需要特别区分：

- LDAP 是协议。
- OpenLDAP 是 LDAP 的开源服务端实现。
- Active Directory（AD）是微软提供的企业目录服务，支持 LDAP 等协议。

可以把 LDAP 理解成访问企业通讯录的一套标准接口。

### 2.2 OAuth 2.0：授权

OAuth 2.0 主要解决授权问题。

例如，一个第三方应用希望访问用户在 GitHub 中的部分资源。

用户可以授权第三方应用访问自己的仓库，但不需要把 GitHub 密码直接交给第三方。

OAuth 2.0 关注的是：

**这个应用被允许访问哪些资源？**

它本身并没有完整定义标准化的用户身份认证机制。

### 2.3 OIDC：身份认证

OIDC 全称 OpenID Connect。

它建立在 OAuth 2.0 之上，增加了标准化的身份认证能力。

简单理解：

- OAuth 2.0：你能访问什么？
- OIDC：你是谁？

例如，用户使用公司账号登录 Agent 平台。

Agent 平台通过 OIDC 向统一身份认证服务发起认证请求，最终获取用户的身份信息。

### 2.4 JWT：令牌格式

JWT 全称 JSON Web Token。

它是一种用于传递声明的 Token 格式。

例如：

```json
{
  "sub": "user_123",
  "preferred_username": "zhangsan",
  "role": "admin",
  "exp": 1790000000
}
```

JWT 可以携带：

- 用户唯一标识
- 用户名
- 角色
- 权限信息
- 过期时间

服务端可以通过验证 JWT 的签名，判断令牌是否由可信的认证服务签发，以及内容是否被篡改。

需要注意，JWT 是一种令牌格式，不是一套认证协议。

---

## 三、Keycloak 在整个体系中扮演什么角色？

现在把前面的技术串起来。

假设公司已经有 LDAP，里面保存了所有员工信息。

我们希望所有业务系统都使用统一登录。

可以引入 Keycloak：

```text
                 企业用户目录
               LDAP / Active Directory
                         |
                         | LDAP 协议
                         |
                         v
                 +---------------+
                 |   Keycloak    |
                 |               |
                 |  用户管理     |
                 |  身份认证     |
                 |  SSO          |
                 |  Token 签发   |
                 |  角色管理     |
                 +---------------+
                         |
                    OIDC / SAML
                         |
          +--------------+--------------+
          |              |              |
          v              v              v
      Agent平台       模型平台        训练平台
          |              |              |
          +--------------+--------------+
                         |
                    统一用户身份
```

各部分职责：

| 组件 | 负责的工作 |
|---|---|
| LDAP | 保存和提供企业用户目录 |
| Keycloak | 统一身份认证、用户管理、会话和 Token 管理 |
| OIDC | 业务系统与认证中心之间的身份认证协议 |
| JWT | 承载身份和授权声明 |
| 业务系统 | 根据身份和业务规则执行权限控制 |

这里有一个重要概念：

**Keycloak 是一个独立运行的身份认证服务，而不是一个需要嵌入每个业务系统的 SDK。**

业务系统通过标准协议与 Keycloak 通信。

另外，Keycloak 可以直接管理用户，不要求一定接入 LDAP。

---

## 四、Keycloak 的六大核心功能

### 4.1 用户管理（User Management）

Keycloak 可以直接创建和管理用户。

例如：

| 用户名 | 姓名 | 邮箱 | 状态 |
|---|---|---|---|
| zhangsan | 张三 | zhangsan@company.com | Enabled |
| lisi | 李四 | lisi@company.com | Enabled |
| wangwu | 王五 | wangwu@company.com | Disabled |

支持：

- 创建和删除用户
- 修改用户属性
- 修改密码
- 禁用用户
- 分配角色
- 管理用户组

因此，即使没有 LDAP，Keycloak 也可以独立作为用户管理中心。

### 4.2 统一身份认证（Authentication）

Keycloak 提供完整的登录认证能力。

常见认证方式：

- 用户名和密码
- MFA 多因素认证
- TOTP 动态验证码
- WebAuthn / Passkeys
- LDAP / Active Directory
- 外部身份提供商登录

例如，用户访问 Agent 平台时，如果还没有登录，Agent 平台可以将用户浏览器重定向到 Keycloak 的登录页面。

用户只需要在 Keycloak 完成认证，业务系统不需要自己实现密码校验。

### 4.3 单点登录（SSO）

SSO 全称 Single Sign-On，即单点登录。

假设公司有三个系统：

```text
Agent 平台
模型管理平台
训练平台
```

没有 SSO 时：

```text
登录 Agent 平台 → 输入密码
登录模型平台   → 再输入密码
登录训练平台   → 再输入密码
```

使用 Keycloak 后：

```text
                 用户
                  |
                  v
             Agent 平台
                  |
                  v
               Keycloak
                  |
              完成认证
                  |
             建立登录会话
                  |
          +-------+-------+
          |               |
          v               v
       模型平台         训练平台
          |               |
          +-------+-------+
                  |
            检查已有会话
                  |
              直接登录
```

这里需要理解一个细节：

SSO 不是简单地把同一个 JWT 复制给所有系统。

真正的机制是：

1. 用户在 Keycloak 完成登录。
2. Keycloak 在浏览器中建立自己的登录会话。
3. 用户访问其他业务系统时，系统将其重定向到 Keycloak。
4. Keycloak 发现用户已经登录。
5. Keycloak 为新的业务系统完成认证流程并返回相应 Token。

因此，多个系统共享的是统一身份认证中心的登录会话，而不是简单共享同一个业务 Token。

### 4.4 用户角色和权限管理（RBAC）

RBAC 全称 Role-Based Access Control，即基于角色的访问控制。

假设 Agent 平台有三类用户：

| 用户 | 角色 | 权限 |
|---|---|---|
| 张三 | Admin | 管理所有 Agent |
| 李四 | Developer | 创建和修改 Agent |
| 王五 | Viewer | 只能查看 Agent |

Keycloak 可以管理这些角色，并将相关角色信息映射到 Token。

例如：

```json
{
  "sub": "user_123",
  "preferred_username": "zhangsan",
  "realm_access": {
    "roles": [
      "admin"
    ]
  }
}
```

Agent 平台验证 Access Token 后，就可以获取用户的角色信息。

Keycloak 常见的角色类型：

**Realm Role**

整个 Realm 范围内的角色。

例如：

```text
admin
employee
developer
```

**Client Role**

针对某个具体业务系统的角色。

例如：

```text
agent-admin
agent-viewer
model-manager
```

此外还有 Group（用户组）。

例如：

```text
研发部
│
├── 后端组
│   ├── 张三
│   └── 李四
│
└── 算法组
    └── 王五
```

可以对整个用户组分配角色，而不需要逐个用户设置。

需要注意：Keycloak 能管理身份和角色，但具体某个用户能不能修改某个 Agent、访问某条任务记录，还需要业务系统结合资源归属和业务规则进行判断。

### 4.5 LDAP 集成（User Federation）

这是 Keycloak 非常重要的功能。

假设公司已经有 LDAP：

```text
LDAP Server
│
├── zhangsan
├── lisi
└── wangwu
```

我们不希望在 Keycloak 中重新创建所有员工。

可以使用 Keycloak 的 User Federation 功能连接 LDAP。

```text
              Keycloak
                  |
                  | LDAP 协议
                  |
                  v
              LDAP Server
                  |
             查询用户目录
                  |
                  v
             返回用户信息
```

这样：

- LDAP 继续负责维护企业用户目录。
- Keycloak 负责统一认证和 SSO。
- 业务系统通过 Keycloak 完成身份认证。
- 用户可以使用企业账号登录多个系统。

需要注意，User Federation 不等于把所有 LDAP 数据一次性复制到 Keycloak。具体采用实时查询、缓存还是导入，以及用户属性是否允许回写，取决于相应配置。

### 4.6 外部身份提供商集成（Identity Brokering）

假设公司已经有一个统一认证系统 A，现在又希望引入 Keycloak。

是否必须废弃 A？

不需要。

Keycloak 可以把其他身份认证服务作为外部身份提供商。

例如：

```text
                 用户
                   |
                   v
                Keycloak
                   |
          +--------+--------+
          |                 |
          v                 v
       公司 SSO           GitHub
        (OIDC)            (OIDC)
          |                 |
          +--------+--------+
                   |
                统一身份
                   |
                   v
               Agent 平台
```

Keycloak 在这里充当 Identity Broker（身份代理）。

它可以对接其他支持 OIDC 或 SAML 的身份提供商。

因此，Keycloak 不仅能自己认证用户，也可以将认证委托给其他身份系统。

---

## 五、Keycloak 的核心概念

真正开始使用 Keycloak 时，会遇到很多专业术语。

其中最重要的是 Realm、Client、User、Group 和 Role。

### 5.1 Realm：身份管理隔离域

Realm 可以理解为一个独立的身份管理空间。

例如：

```text
Keycloak
│
├── master
│   └── Keycloak 管理员
│
├── company
│   ├── Users
│   ├── Groups
│   ├── Roles
│   └── Clients
│
└── test
    ├── Users
    ├── Groups
    ├── Roles
    └── Clients
```

不同 Realm 可以拥有独立的：

- 用户
- 用户组
- 角色
- Client
- 认证配置

例如：

- company：正式环境员工。
- test：测试环境用户。

一般不要将所有业务用户和 Client 都放在 master Realm 中。

### 5.2 Client：接入 Keycloak 的应用

假设公司有三个业务系统：

```text
Keycloak
│
├── Client: agent-platform
├── Client: model-platform
└── Client: training-platform
```

每个接入 Keycloak 的应用都是一个 Client。

创建 Client 时，需要配置：

- Client ID
- Client 类型
- Redirect URI
- 认证流程
- Client Secret（适用时）

这里需要特别区分两种类型。

| 类型 | 适用场景 | 是否能安全保存 Secret |
|---|---|---|
| Public Client | 浏览器 SPA、移动端 | 不能 |
| Confidential Client | 后端 Web 应用、服务端 | 可以 |

例如：

如果 Agent 平台使用 Go 后端处理 OIDC 登录，可以使用 Confidential Client。

如果是纯浏览器 SPA，则通常使用 Public Client，并启用 PKCE。

### 5.3 User：用户

代表具体的登录用户。

例如：

```text
username: zhangsan
email: zhangsan@company.com
enabled: true
```

### 5.4 Group：用户组

用于将多个用户组织起来。

例如：

```text
研发部
├── 后端组
├── 算法组
└── 前端组
```

可以将角色分配给 Group，使组内用户继承相应的角色。

### 5.5 Role：角色

代表一组权限身份。

例如：

```text
admin
developer
viewer
```

用户可以拥有多个角色。

### 5.6 Protocol Mapper：Token 字段映射

这是一个很实用的功能。

假设 LDAP 中有用户属性：

```json
{
  "username": "zhangsan",
  "department": "algorithm",
  "employee_id": "10001"
}
```

我们希望 Agent 平台登录后，可以直接从 Token 中获取部门信息。

可以使用 Protocol Mapper 将用户属性映射到 Token：

```json
{
  "sub": "user_123",
  "preferred_username": "zhangsan",
  "department": "algorithm",
  "employee_id": "10001"
}
```

这样业务系统就不必每次都去 LDAP 查询部门信息。

需要注意，属性是否进入 ID Token、Access Token 或 UserInfo，需要分别配置。

---

## 六、Keycloak 最核心的工作流程：OIDC 登录

前面介绍了很多概念，现在通过一个完整的登录流程把它们串起来。

假设我们有一个 Go 开发的 Agent 平台，希望使用 Keycloak 实现统一登录。

参与者：

- Browser：用户浏览器。
- Agent：业务系统。
- Keycloak：身份认证中心。

### 第一步：用户访问 Agent 平台

用户打开：

```http
GET /agent
```

Agent 发现用户尚未登录，于是将浏览器重定向到 Keycloak。

### 第二步：跳转到 Keycloak

浏览器访问 Keycloak 的 Authorization Endpoint：

```http
GET /authorize?
    response_type=code
    &client_id=agent-platform
    &redirect_uri=https://agent.example.com/callback
    &scope=openid profile email
    &state=abc123
    &nonce=xyz456
    &code_challenge=...
    &code_challenge_method=S256
```

几个关键参数：

| 参数 | 含义 |
|---|---|
| response_type | 使用授权码模式 |
| client_id | 哪个应用发起认证 |
| redirect_uri | 认证完成后的回调地址 |
| scope | 希望获取哪些信息 |
| state | 将请求与回调关联，防止 CSRF |
| nonce | 将 ID Token 与本次认证请求绑定 |
| code_challenge | PKCE 使用的挑战值 |

这里的：

```text
scope=openid profile email
```

其中 openid 是关键。

它告诉认证服务器：这次请求使用的是 OpenID Connect 身份认证。

### 第三步：Keycloak 验证用户

Keycloak 展示登录页面。

用户输入用户名和密码。

Keycloak 验证用户身份。

如果用户来自 LDAP，则可以根据 LDAP Federation 的配置完成相应的认证和用户信息查询。

这里有一个非常重要的特点：

**Agent 平台不需要直接获取或保存用户密码。**

密码由 Keycloak 负责处理。

### 第四步：返回 Authorization Code

认证成功后，Keycloak 将浏览器重定向到：

```http
https://agent.example.com/callback?code=AUTH_CODE&state=abc123
```

这里返回的是一个临时授权码，而不是用户密码，也不是最终的 Token。

### 第五步：使用授权码交换 Token

Agent 后端拿着授权码，向 Keycloak 的 Token Endpoint 发起请求：

```http
POST /token

grant_type=authorization_code
code=AUTH_CODE
client_id=agent-platform
redirect_uri=https://agent.example.com/callback
code_verifier=...
```

如果是 Confidential Client，还需要进行客户端身份认证。

Keycloak 验证授权码、客户端和 PKCE 信息后，返回 Token：

```json
{
  "access_token": "eyJhbGciOi...",
  "id_token": "eyJhbGciOi...",
  "refresh_token": "eyJhbGciOi...",
  "token_type": "Bearer",
  "expires_in": 3600
}
```

### 第六步：Agent 验证身份并建立 Session

Agent 验证 ID Token：

- 签名是否合法？
- Issuer 是否可信？
- Audience 是否匹配？
- Token 是否过期？
- Nonce 是否与本次认证请求一致？

验证成功后，Agent 就可以确认用户身份。

通常后端 Web 应用会建立自己的 Session，通过安全的 Cookie 维持用户登录状态。

### 第七步：访问业务 API

后续访问受保护的 API 时，可以使用 Access Token：

```http
GET /api/models
Authorization: Bearer ACCESS_TOKEN
```

API 服务需要验证 Access Token 的签名、Issuer、Audience、有效期以及所需的权限。

至此，一次完整的 OIDC 登录流程就结束了。

---

## 七、OIDC 中三个重要的 Token

理解 Token 是理解 Keycloak 的关键。

### 7.1 ID Token

ID Token 用来告诉客户端：

**当前登录的用户是谁？**

例如：

```json
{
  "iss": "https://sso.example.com/realms/company",
  "sub": "user_123",
  "aud": "agent-platform",
  "preferred_username": "zhangsan",
  "email": "zhangsan@example.com",
  "exp": 1790000000
}
```

其中：

| 字段 | 含义 |
|---|---|
| iss | Token 签发者 |
| sub | 用户唯一标识 |
| aud | Token 面向的客户端 |
| preferred_username | 用户名 |
| email | 邮箱 |
| exp | 过期时间 |

### 7.2 Access Token

Access Token 用来访问受保护的 API。

例如：

```http
GET /api/models
Authorization: Bearer ACCESS_TOKEN
```

API 服务验证 Access Token 后，判断请求是否允许访问。

注意：Access Token 不一定是 JWT，也可能是不透明字符串。

### 7.3 Refresh Token

Refresh Token 用于获取新的 Token。

例如：

```text
Access Token 过期
       |
       v
使用 Refresh Token
       |
       v
请求 Keycloak
       |
       v
获取新的 Access Token
```

这样用户通常不需要重新输入密码。

三个 Token 的职责：

| Token | 作用 |
|---|---|
| ID Token | 告诉客户端用户是谁 |
| Access Token | 访问受保护的资源 |
| Refresh Token | 获取新的 Token |

特别注意：

**不要将 ID Token 当作 API 的 Access Token 使用。**

两者的受众和用途不同。

---

## 八、除了用户登录，Keycloak 还支持服务之间的认证

前面介绍的是用户登录。

但在 Agent 平台中，还有一个非常重要的场景：

Agent A 调用 Agent B。

例如：

```text
Agent A
   |
   | HTTP 请求
   v
Agent B
```

Agent B 如何知道请求确实来自 Agent A？

可以使用 OAuth 2.0 的 Client Credentials Grant。

### 8.1 什么是 Client Credentials？

这是一种面向服务的认证方式。

服务不需要模拟某个用户登录，而是使用自己的客户端身份获取 Access Token。

流程：

```text
              Agent A
                 |
                 | client_id
                 | client_secret
                 |
                 v
              Keycloak
                 |
                 | 验证客户端身份
                 |
                 v
           签发 Access Token
                 |
                 v
              Agent A
                 |
                 | Authorization: Bearer TOKEN
                 |
                 v
              Agent B
                 |
                 | 验证 Token
                 |
                 v
              执行业务
```

Keycloak 可以为 Client 配置 Service Account。

Service Account 可以理解成一个代表应用自身的服务身份，而不是某个真实员工账号。

### 8.2 用户认证与服务认证的区别

| 场景 | 使用的机制 |
|---|---|
| 员工登录 Agent 平台 | OIDC Authorization Code + PKCE |
| Agent A 调用 Agent B | OAuth 2.0 Client Credentials |
| 用户访问受保护 API | Access Token |
| 多个 Web 系统统一登录 | OIDC SSO |

这在微服务和 Agent 系统中非常常见。

---

## 九、Keycloak 如何部署？

Keycloak 是一个独立的服务，可以使用 Docker 或 Kubernetes 部署。

一个典型架构：

```text
                 Browser / Internal Network
                           |
                           v
                    Ingress / Gateway
                           |
                           v
                    +-------------+
                    |  Keycloak   |
                    +-------------+
                           |
                           v
                    +-------------+
                    | PostgreSQL  |
                    +-------------+
                           |
                      持久化数据
```

各组件职责：

- Ingress：提供外部访问入口和 HTTPS。
- Keycloak：处理认证、用户管理和 Token 签发。
- PostgreSQL：持久化用户、Realm、Client、认证配置等数据。

生产环境需要考虑：

1. PostgreSQL 持久化和备份。
2. Keycloak 高可用和集群部署。
3. HTTPS 和安全的外部访问地址。
4. 数据库连接池和容量。
5. Session 和缓存管理。
6. 密钥轮换。
7. 版本升级和灾难恢复。

不要直接将开发模式的配置用于生产环境。

---

## 十、如何在 Go Agent 平台中接入 Keycloak？

假设现在要把自研 Agent 平台接入公司统一认证体系。

可以按下面的步骤实现。

### 第一步：部署 Keycloak

先部署 Keycloak 和 PostgreSQL。

确认可以通过浏览器访问 Keycloak 管理后台。

### 第二步：创建 Realm

创建一个 Realm：

```text
agent
```

这个 Realm 负责管理 Agent 平台相关的身份认证配置。

### 第三步：创建 Client

创建一个 Client：

```text
Client ID: agent-platform
```

根据应用架构选择 Public Client 或 Confidential Client。

配置：

```text
Valid Redirect URIs:
https://agent.example.com/callback
```

并启用合适的 Authorization Code Flow 和 PKCE 配置。

### 第四步：创建用户和角色

创建两个用户：

```text
zhangsan
lisi
```

创建角色：

```text
admin
developer
viewer
```

给用户分配角色。

### 第五步：Go 后端接入 OIDC

Go 后端使用 OIDC 客户端库，完成：

1. 发现 Keycloak 的 OIDC 配置。
2. 生成 Authorization URL。
3. 重定向浏览器。
4. 接收 Authorization Code。
5. 交换 Token。
6. 验证 ID Token。
7. 建立本地 Session。

Keycloak 的 Discovery 地址通常是：

```text
https://sso.example.com/realms/agent/.well-known/openid-configuration
```

访问后可以获取：

- Authorization Endpoint
- Token Endpoint
- UserInfo Endpoint
- JWKS URI
- Issuer
- 支持的认证能力

其中 JWKS URI 提供验证 JWT 签名所需的公开密钥。

### 第六步：实现 API 权限控制

例如：

```text
GET /api/agents
    viewer、developer、admin 均可访问

POST /api/agents
    developer、admin 可以访问

DELETE /api/agents/:id
    admin 可以访问
```

Go 后端验证 Access Token，并根据其中的角色或权限声明进行判断。

注意：对于具体 Agent 资源，还要检查资源归属、租户隔离等业务规则。

---

## 十一、Keycloak 的局限性

Keycloak 很强大，但它并不是所有身份和权限问题的最终解决方案。

### 11.1 它不是业务数据库

Keycloak 负责身份管理，不适合存储：

- Agent 任务
- 模型配置
- 训练记录
- 业务数据

这些仍然应该由业务系统自己的数据库负责。

### 11.2 它不是完整的业务权限系统

Keycloak 可以提供角色管理和细粒度授权能力。

但例如：

```text
用户 A 能不能修改 Agent 123？
用户 B 能不能查看训练任务 456？
用户 C 能不能访问某个团队的数据？
```

这些问题通常需要结合业务系统自己的资源权限模型判断。

### 11.3 接入 Keycloak 不意味着自动获得 SSO

每个业务系统仍然需要正确实现 OIDC 或 SAML 接入。

Keycloak 只是提供统一的身份认证服务。

### 11.4 需要一定的运维成本

生产环境需要考虑：

- 数据库
- 高可用
- 集群
- 网络安全
- 版本升级
- Token 密钥管理

---

## 十二、总结：建立完整的身份认证知识体系

最后，把前面所有技术放在一起。

```text
                 身份数据层
          LDAP / Active Directory
                     |
                     v
                 身份管理层
                  Keycloak
                     |
                     v
                 协议层
             OIDC / OAuth 2.0
                     |
                     v
                 令牌层
              JWT / Access Token
                     |
                     v
                 业务系统
          Agent / Model / Training
                     |
                     v
                 权限控制
                 RBAC / ABAC
```

各技术的定位：

| 技术 | 一句话理解 |
|---|---|
| LDAP | 提供企业用户目录的访问能力 |
| Active Directory | 微软的企业目录服务 |
| Keycloak | 统一身份认证和访问管理平台 |
| OAuth 2.0 | 解决授权问题 |
| OIDC | 解决身份认证问题 |
| JWT | 传递身份和授权声明的令牌格式 |
| SAML | 企业级身份联合与单点登录协议 |
| RBAC | 基于角色进行权限控制 |
| SCIM | 跨系统同步用户生命周期信息 |
| PAM | Linux 可插拔认证模块机制 |

### 推荐学习顺序

对于初学者，建议按照下面的顺序学习：

1. **LDAP**：理解企业用户目录和用户组。
2. **OAuth 2.0**：理解授权码模式、Access Token 和 Refresh Token。
3. **OIDC**：理解身份认证、ID Token、Discovery 和 SSO。
4. **JWT**：理解 Token 的结构、签名和验签。
5. **RBAC**：理解认证之后如何进行权限控制。
6. **Keycloak**：把前面的技术整合起来，实际搭建统一认证服务。

### 结语

理解 Keycloak，实际上是在理解现代企业系统如何解决身份认证和访问控制问题。

在传统架构中，每个业务系统可能独立管理自己的用户和密码。

而在现代微服务架构中，通常会把身份认证能力抽离出来，形成统一的身份认证中心。

Keycloak 就是承担这个角色的一个成熟开源方案。

对于 Agent 平台而言，这套体系尤其有价值：它不仅可以解决员工登录、统一认证和多用户权限管理，还可以进一步解决不同 Agent、服务之间的身份认证问题。

当你真正理解 LDAP、OIDC、JWT 和 RBAC 的分工后，就能够从整体架构层面理解企业级 Agent 平台的认证与权限体系，而不只是停留在调用一个登录 SDK 的层面。

## 参考资料

- [Keycloak 官方网站](https://www.keycloak.org/)
- [Keycloak Server Administration Guide](https://www.keycloak.org/docs/latest/server_admin/)
- [Keycloak Securing Applications](https://www.keycloak.org/securing-apps/oidc-layers)
- [Keycloak Authorization Services](https://www.keycloak.org/docs/latest/authorization_services/)
- [OpenID Connect 官方规范](https://openid.net/developers/how-connect-works/)
- [OAuth 2.0 RFC 6749](https://datatracker.ietf.org/doc/html/rfc6749)
- [JWT RFC 7519](https://datatracker.ietf.org/doc/html/rfc7519)


## 附录：Alice 登录和 Agent A 调用服务，令牌里写的是谁？

假设 Alice 刚在浏览器里登录了 Agent 平台。几分钟后，Agent A 用自己的客户端凭据申请了一枚令牌。下游服务能把这次调用记在 Alice 名下吗？

**只凭这枚令牌，不能。** 我在本机启动了 Keycloak 26.4.7，在同一个 `agent` Realm 里分别跑了第六节和第八节的流程。两次请求都成功了，但两枚 Access Token 的 `sub` 不同。这个字段标识令牌所代表的主体。

| 实测项目 | Alice 登录平台 | Agent A 以自己的身份请求令牌 |
|---|---|---|
| 客户端 | `agent-platform` | `agent-a` |
| 授权方式 | 授权码 + PKCE（S256） | Client Credentials |
| 返回的令牌 | Access Token、ID Token、Refresh Token | Access Token |
| Access Token 的主体 | 和 Alice 的 ID Token 中的 `sub` 一致 | Agent A 的服务账号 |

实验里，浏览器先带着授权码回到应用。脚本核对 `state`，用授权码和 `code_verifier` 换取令牌，再用该 Realm 的公钥验证签名，并核对 ID Token 的签发者、受众、有效期和 `nonce`。第二次请求只用了 Agent A 的客户端凭据，没有传入 Alice 的令牌。

这对审计日志有一个直接影响。若 Agent A 代 Alice 提交训练任务，服务账号的令牌只能证明服务身份。要把任务归到 Alice 名下，下游还需要能验证用户授权的依据，例如为目标 API 签发、携带用户身份和相应权限的访问令牌。

### 本地复现

下载[实验脚本](/examples/keycloak-local-check.cjs)和 [Keycloak 26.4.7](https://github.com/keycloak/keycloak/releases/tag/26.4.7)，将脚本与解压后的全新 `keycloak-26.4.7` 目录放在一起。在 macOS 上准备好 Java 21、Node.js 24 和 Google Chrome，设置好 `JAVA_HOME` 后，在该目录的上一级运行以下命令。

```bash
npm install --no-save playwright-core@1.65.1
node keycloak-local-check.cjs ./keycloak-26.4.7
```

本次输出只列出令牌字段名和主体比对结果。

```text
alice access_token, id_token, refresh_token
agent-a access_token
Different subjects verified. No token values printed.
```

脚本在临时目录里启动只监听本机的开发实例，随机生成测试密码和客户端密钥，结束后关闭实例并删除副本。实验使用 Keycloak 本地用户，未接入 LDAP，也没有调用实际的训练 API。表中列出的令牌种类仅对应本次客户端配置。
