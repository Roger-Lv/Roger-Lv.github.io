---
title: "DTO、DO 和 Biz 各管什么？跟一笔 39.80 元的订单走一遍"
date: 2026-12-04 13:58:00
categories: 后端
tags: [Go, 架构设计]
description: "从下单请求到数据库里的一行记录，跟着同一笔订单看 DTO、领域对象、Biz 和 Repository 的分工，以及为什么不同项目里的 DO 有不同含义。"
cover: false
top_img: /img/default_top_img.jpg
toc: true
toc_number: false
quizzes:
  price:
    type: 随堂单选 · 1 / 3
    question: 商品每件 19.90 元。客户端下单买两件，额外传来 total_amount 为 0.01。哪一处决定最终金额？
    choices:
      - answer: 请求 DTO，它装着客户端提交的数字
        explanation: 请求表达购买意图。本例只接受商品和数量，调用方没有定价权。
      - answer: 下单用例，它按服务端价格和有效数量计算
        correct: true
        explanation: Biz 从可信商品记录取得 1990 分，乘以 2 得到 3980 分，订单保存这个结果。
      - answer: 响应 DTO，返回时把金额改为 39.80
        explanation: 响应 DTO 负责表示已经确定的金额。只改返回值会让数据库里的交易金额与用户看到的不一致。
  rename:
    type: 随堂单选 · 2 / 3
    question: 数据库把 amount_cent 改名，存储单位、定价规则和 HTTP 接口都不变。优先改哪里？
    choices:
      - answer: Data 层的 SQL 或 ORM 映射，以及相应的数据库迁移
        correct: true
        explanation: 变化来自存储结构。只要 Data 继续还原出正确的 TotalCents，业务用例和接口可以沿用。
      - answer: 让前端把 total_amount 一起改名
        explanation: 客户端依赖响应契约，数据库列名没有出现在这个契约中。
      - answer: 修改订单取消方法
        explanation: 取消方法关注订单所处的状态，金额列的名字没有改变状态规则。
  workflow:
    type: 随堂单选 · 3 / 3
    question: 用户已登录，又在创建工作流的请求里填写了 tenant_id。接下来还要确认什么？
    choices:
      - answer: 只需确认 tenant_id 的字符串格式
        explanation: 格式合法说明能解析这个 ID，还无法说明用户有权在该租户的目标项目中操作。
      - answer: 只需确认数据库里存在这个租户
        explanation: 租户存在和具体用户具有创建权限是两项独立条件。
      - answer: 用可信身份检查目标项目与租户的关系，以及用户在其中的创建权限
        correct: true
        explanation: 认证回答谁在发起请求，授权决定这个人能否在具体资源上执行创建操作。
---

一个用户点了“买两件”。发给后端的请求只有商品编号和数量，订单表里却写着 `amount_cent = 3980`、`status_code = 0`，前端最后拿到的是 `"total_amount": "39.80"`。这几个值分别是谁决定的？

**DTO 描述接口收发的数据，Biz 组织一次业务操作，DO 的意思要先看项目约定。** 在下面的订单服务里，DO 指业务代码使用的领域对象，数据库记录另称 PO。于是这笔订单很好追踪：客户端说要买两件，Biz 按每件 19.90 元算出总价，订单记下 3980 分；接口层在返回时把它排成两位小数。

<!-- more -->

## 一、先弄清项目里那个 DO 指什么

两个仓库都可以有个叫 `OrderDO` 的类型，打开以后却是不同的东西。看谁创建它、谁使用它，比猜后缀可靠。

| 名称 | 它回答什么问题 | 在订单服务里的例子 |
| --- | --- | --- |
| DTO，Data Transfer Object | 调用方能提交什么，或者从接口拿到什么？ | 下单请求、订单详情响应 |
| DO，Domain Object | 业务中的对象有哪些状态，可以做哪些事？ | 一个订单，以及它的取消规则 |
| DO，Data Object | 数据表里的一行怎样映射成对象？ | 带列名、状态编码和版本号的订单记录 |
| Biz，Business | 为了完成这次操作，要执行哪些规则、调用哪些能力？ | 查商品、检查是否在售、计算金额、创建订单 |

阿里 Java 开发手册采用表中的 **Data Object**，把它与数据库表结构对应起来。Kratos 的参考布局则把 **Domain Object** 和业务用例放在 `biz`，把持久化对象（PO，Persistent Object）和存储实现放在 `data`。所以读到“把 DTO 转成 DO”时，值得先看下一行：这个对象是去执行订单规则，还是被交给 ORM 写表？[阿里 Java 开发手册](https://github.com/alibaba/Alibaba-Java-Coding-Guidelines) · [Kratos 项目布局](https://go-kratos.dev/docs/intro/layout/)

## 二、一次下单，调用经过哪些地方？

假设商品 `product_1001` 在售，单价 1990 分。已登录用户 `user_42` 用 `POST /orders` 买两件。图里的接口层、业务层、数据层都可以在同一个 Go 程序里，通过普通函数调用协作。

```mermaid
sequenceDiagram
    participant C as 客户端
    participant S as 接口层 Service
    participant B as 业务层 Biz
    participant R as 数据层 Data
    participant D as 数据库
    C->>S: 商品 product_1001，数量 2
    S->>B: 可信身份 user_42、商品、数量
    B->>R: 查询商品
    R->>D: 读取商品记录
    D-->>R: 在售，单价 1990 分
    R-->>B: 商品及价格
    B->>B: 检查购买规则，计算 1990 × 2
    B->>R: 创建待支付订单，金额 3980 分
    R->>D: 写入订单记录
    D-->>R: 写入成功
    R-->>B: 已创建的订单
    B-->>S: 订单号、金额、业务状态
    S-->>C: order_8001，39.80，pending
```

沿实线走，经过的是能调用的代码：Service 接请求，Biz 执行下单，Data 读写数据库。沿箭头上的文字看，才会看到各种对象：请求 DTO 进入接口层，领域对象交给数据层，响应 DTO 回到客户端。把这两件事分清，就能理解为什么没必要找一条叫“DTO 层 → DO 层 → Biz 层”的调用链。

## 三、DTO 把接口的承诺写清楚

创建订单时，客户端表达两件事：买哪个商品，买几件。

```json
{"product_id": "product_1001", "quantity": 2}
```

订单创建成功后，客户端关心的是另一组信息：

```json
{"order_id": "order_8001", "total_amount": "39.80", "status": "pending"}
```

在 Go 里，这两份契约可以直接写成不同的类型。DTO 是程序中的对象，JSON 是它在这个 HTTP 接口上的一种表示；换成 RPC，也可以用 Protobuf 消息承担相同职责。[Fowler 对 DTO 的定义](https://martinfowler.com/eaaCatalog/dataTransferObject.html)

```go
type CreateOrderRequest struct {
    ProductID string `json:"product_id"`
    Quantity  int    `json:"quantity"`
}

type CreateOrderResponse struct {
    OrderID     string `json:"order_id"`
    TotalAmount string `json:"total_amount"`
    Status      string `json:"status"`
}
```

请求里没有买家身份、成交价和支付状态。身份来自已经验证过的会话或令牌，价格来自服务端定价，初始状态由下单规则决定。接口层可以先检查商品编号是否缺失、数量能否解析成整数；所有下单入口共同遵守的限购规则，还要在业务用例里执行。

同样是订单，列表接口可能只返回编号、金额和状态，详情接口要多给商品明细，管理后台才需要审核记录。为每个接口明确输出哪些字段，数据库以后新增内部备注 `risk_review_note` 时，公开响应就有清晰的边界。[Microsoft 的 DTO 示例](https://learn.microsoft.com/en-us/aspnet/web-api/overview/data/using-web-api-with-entity-framework/part-5)

## 四、领域对象保存业务事实，Biz 组织业务步骤

下单成功后，系统里就有了一笔确定的交易。业务代码看到的订单可以长这样。示例只处理人民币，用整数“分”保存金额：

```go
type Order struct {
    ID         string
    BuyerID    string
    ProductID  string
    Quantity   int
    TotalCents int64
    Status     OrderStatus
}
```

它也能保护属于订单自身的规则。假设只有待支付订单可以直接取消，所有执行取消的入口都可以调用同一个方法。这里的 `OrderPending` 和 `OrderCancelled` 是业务状态，`ErrOrderCannotCancel` 表示当前状态不允许取消。[Fowler 对领域模型的定义](https://martinfowler.com/eaaCatalog/domainModel.html)

```go
func (o *Order) Cancel() error {
    if o.Status != OrderPending {
        return ErrOrderCannotCancel
    }
    o.Status = OrderCancelled
    return nil
}
```

但仅靠 `Order.Cancel()` 还回答不了“谁有权取消这笔订单”。完整的取消用例要读取订单、验证调用者是否有权限、执行状态变化，再把变化保存下来。**订单对象掌握自己的状态规则，Biz 把完成一次操作需要的人、数据和规则放到一起。**

回到下单，业务用例可以写成下面的步骤。这里的 `actor` 是入口传入的可信身份，`repo` 表示存取相应业务对象的接口。

```text
CreateOrder(actor, productID, quantity)
  1. 检查数量是否在允许范围内
  2. 通过 productRepo 读取商品，确认存在且在售
  3. 用服务端单价计算金额：1990 分 × 2 = 3980 分
  4. 创建 Order：买家 user_42，金额 3980 分，状态待支付
  5. 通过 orderRepo 保存订单，写入成功后返回创建结果
```

这套规则也适用于消息队列或后台入口。要测试“下架商品不能购买”，给用例一个返回下架商品的假 Repository，再断言它拒绝下单、没有调用订单写入，就能直接验证业务决策。

如果再加上扣库存，就多了一个跨步骤的要求。仓库只剩一件时，两笔并发请求都可能查到库存为一。若订单和库存位于同一数据库，可以在同一事务内执行带剩余数量条件的扣减、检查受影响行数，再写订单。这样，“扣减失败不能留下有效订单”才落实到了真实写入路径。

## 五、数据库怎么存，谁来做转换？

Biz 需要的是“按 ID 找到订单”“创建订单”“保存修改”等能力，可以在业务包中声明接口：

```go
type OrderRepo interface {
    FindByID(ctx context.Context, id string) (*Order, error)
    Create(ctx context.Context, order *Order) (*Order, error)
    Update(ctx context.Context, order *Order) error
}
```

Data 包提供具体实现，负责查哪张表、如何映射字段、怎样把数据库错误转换给上层。程序启动时把实现传给 Biz。**运行时是 Biz 调用 Repository；编译时，Biz 只需知道自己定义的接口。** 这样就能解释一个常见现象：调试器从 `biz` 跳到了 `data`，而 `biz` 包里找不到对 `data` 的导入。[Repository 模式](https://martinfowler.com/eaaCatalog/repository.html) · [Kratos 的分层示例](https://go-kratos.dev/zh-cn/docs/guide/service-development/)

把同一笔订单摊开看，两处转换就清楚了：

| 看这笔订单的位置 | 金额 | 状态 | 谁关心这些字段 |
| --- | --- | --- | --- |
| 响应 DTO | `"39.80"` | `"pending"` | 调用方关心接口字段、类型和兼容性 |
| 领域对象 Order | `TotalCents = 3980` | `OrderPending` | 业务代码关心能否支付、取消或退款 |
| 持久化对象 PO | `amount_cent = 3980` | `status_code = 0` | Data 还可能读取版本号、创建时间和软删除标记 |

数据层知道本表的 `0` 代表待支付，负责把它还原成业务状态。接口层知道对外承诺的拼写是 `pending`，金额要保留两位小数。数据库明天把 `amount_cent` 改名，只要存储映射正确，调用方仍然收到 `"39.80"`。反过来，详情接口想显示商品名称，也可以查询后组装响应，无须为这个字段改订单表。

## 六、换一个仓库，Service 和 Biz 还这样分吗？

在常见的 Controller / Service / DAO 项目里，Controller 处理请求，Service 执行业务逻辑，DAO 访问数据，项目里可能没有 `biz/` 目录。在 Kratos 的参考布局里，`service` 适配接口，`biz` 放领域对象和用例，`data` 实现存储访问。两套叫法都能组织同一笔下单业务。[阿里 Java 开发手册](https://github.com/alibaba/Alibaba-Java-Coding-Guidelines) · [Kratos 项目布局](https://go-kratos.dev/docs/intro/layout/)

读陌生代码时，可以从一次变更倒推边界。前端把金额字段改成字符串，要找负责响应转换的代码；产品规定下架商品禁止购买，要找所有下单入口共用的规则；数据库修改状态编码，要找维护列映射的地方。哪一个包叫 `service`，顺着这三次变更很快就能看明白。

## 七、换到多租户工作流，边界还成立吗？

假设用户提交工作流名称、配置、目标租户和项目 ID。请求 DTO 可以列出这些字段。真正开始创建之前，平台还要回答：**登录的是谁？项目属于哪个租户？这个人在这个项目里有创建权限吗？**

| 工作流创建过程 | 职责归属 |
| --- | --- |
| 解析请求，取得已认证用户 | 接口层和认证中间件 |
| 确认租户、项目和调用者的关系，检查创建权限与配额 | Biz 用例调用授权策略和配额能力 |
| 决定新工作流初始状态，以及随后允许的状态变化 | Workflow 领域对象或集中维护的业务规则 |
| 写入工作流、配置和必要的配额记录 | Data / Repository 实现 |
| 返回 ID、名称、状态 | 接口层组装响应 DTO |

请求里的 `tenant_id` 有用，它表达“我想在哪个租户下创建”；只有结合可信身份和目标资源做授权，才能得出“我可以在这里创建”。这与订单里的价格是同一条边界：调用方表达意图，服务端据此作出业务决定。

## 八、什么时候值得把类型拆开？

一个只有单一入口、几个字段的 CRUD 小服务，可以先把接口、业务规则和数据访问写清楚。每多维护一种几乎相同的类型，就多一份转换代码。等出现具体的变化原因再拆，收益更容易看见：审核备注需要留在内部、同一条规则要供三个入口调用、数据库状态码和对外契约各自演进。

最后用三道题试一下。第一题看定价权，第二题看字段变化应该停在哪里，第三题把同一套判断带回工作流平台。

{% self_check price %}

{% self_check rename %}

{% self_check workflow %}
