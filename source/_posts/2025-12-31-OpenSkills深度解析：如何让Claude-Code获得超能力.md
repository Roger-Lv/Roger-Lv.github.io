---
title: OpenSkills深度解析：如何让Claude Code获得超能力
date: 2025-12-31
updated:
tags: [agent,memory]
categories: Agent
keywords:
description:
top_img: /img/default_top_img.jpg
comments:
cover: /img/cover/MemEvolve.png
toc:
toc_number:
toc_style_simple:
copyright:
copyright_author:
copyright_author_href:
copyright_url:
copyright_info:
mathjax:
katex:
aplayer:
highlight_shrink:
aside:
abcjs:





---

# OpenSkills深度解析：如何让Claude Code获得超能力

## 引言：AI编程助手的新纪元

在AI编程助手日益普及的今天，Claude Code作为Anthropic推出的专业编程助手，其**技能系统**（Skills System）为用户提供了强大的扩展能力。然而，原生的技能系统存在一些限制：只能从官方市场安装、无法使用私有技能、难以跨项目共享等。

**OpenSkills**项目应运而生，它完美复刻了Claude Code的技能系统，同时提供了更大的灵活性和控制权。本文将深入解析OpenSkills的技术架构，并详细说明如何让Claude Code使用这个项目作为技能。

## 一、OpenSkills项目核心价值

### 1.1 什么是OpenSkills？
OpenSkills是一个**开源命令行工具**，实现了与Claude Code 100%兼容的技能系统。它允许用户：

- ✅ 从任何GitHub仓库安装技能（不仅仅是官方市场）
- ✅ 安装本地路径或私有Git仓库的技能
- ✅ 跨多个AI代理共享技能
- ✅ 在项目中版本控制技能
- ✅ 通过符号链接进行本地技能开发

### 1.2 技术架构概览
```mermaid
graph TB
    subgraph "OpenSkills架构"
        A[TypeScript源码] --> B[tsup编译]
        B --> C[JavaScript输出]
        C --> D[npm包发布]
    end
    
    subgraph "用户环境"
        E[npm安装] --> F[命令行工具]
        F --> G[技能管理]
        G --> H[AGENTS.md生成]
    end
    
    subgraph "Claude Code集成"
        I[AGENTS.md] --> J[系统提示词]
        J --> K[技能调用]
        K --> L[Bash命令执行]
    end
    
    D --> E
    H --> I
```

## 二、Claude Code技能系统深度解析

### 2.1 原生技能系统工作原理
Claude Code的技能系统基于**渐进式披露**（Progressive Disclosure）原则：

```xml
<!-- Claude Code系统提示词中的技能部分 -->
<skills_instructions>
当用户要求执行任务时，检查下面的可用技能是否能更有效地完成任务。

如何使用技能：
- 使用Skill工具调用技能，只提供技能名称（无参数）
- 调用技能时，会看到<command-message>"{name}"技能正在加载</command-message>
- 技能的提示词将展开并提供详细说明

重要：
- 只使用下面<available_skills>中列出的技能
- 不要调用已经在运行的技能
</skills_instructions>

<available_skills>
<skill>
<name>pdf</name>
<description>全面的PDF操作工具包...</description>
<location>plugin</location>
</skill>
</available_skills>
```

### 2.2 技能调用流程
1. **用户请求**：用户要求"从PDF提取数据"
2. **技能匹配**：Claude扫描`<available_skills>`，找到"pdf"技能
3. **技能调用**：Claude执行`Skill("pdf")`
4. **内容加载**：SKILL.md内容加载到上下文
5. **任务执行**：Claude按照技能说明完成任务

## 三、OpenSkills与Claude Code的完美集成

### 3.1 兼容性保证
OpenSkills实现了与Claude Code**100%兼容**的技能格式：

| 方面             | Claude Code                          | OpenSkills       |
| ---------------- | ------------------------------------ | ---------------- |
| **提示词格式**   | `<available_skills>` XML             | 相同的XML格式    |
| **文件夹结构**   | `.claude/skills/`                    | 相同的文件夹结构 |
| **SKILL.md格式** | YAML前置元数据 + Markdown            | 相同的格式       |
| **渐进式披露**   | 支持                                 | 支持             |
| **捆绑资源**     | `references/`, `scripts/`, `assets/` | 相同的资源结构   |

### 3.2 集成工作流程
```mermaid
sequenceDiagram
    participant U as 用户
    participant O as OpenSkills CLI
    participant F as 文件系统
    participant C as Claude Code
    participant A as AI代理
    
    U->>O: openskills install anthropics/skills
    O->>F: 下载技能到.claude/skills/
    U->>O: openskills sync
    O->>F: 更新AGENTS.md
    C->>F: 读取AGENTS.md
    C->>A: 包含技能列表到系统提示词
    U->>A: "处理这个PDF文件"
    A->>O: 执行Bash("openskills read pdf")
    O->>F: 读取SKILL.md内容
    O->>A: 返回技能详细说明
    A->>A: 按照技能说明执行任务
```

### 3.3 实际使用示例

#### 3.3.1 基础安装流程
```bash
# 1. 安装OpenSkills
npm install -g openskills

# 2. 从Anthropic官方仓库安装技能
openskills install anthropics/skills

# 3. 同步到AGENTS.md
openskills sync
```

#### 3.3.2 生成的AGENTS.md结构
OpenSkills会生成与Claude Code完全兼容的AGENTS.md文件：

```xml
<skills_system priority="1">

## Available Skills

<!-- SKILLS_TABLE_START -->
<usage>
当用户要求执行任务时，检查下面的可用技能是否能更有效地完成任务。

如何使用技能：
- 调用: Bash("openskills read <skill-name>")
- 技能内容将加载详细的任务完成说明
- 基础目录提供用于解析捆绑资源

使用说明：
- 只使用下面<available_skills>中列出的技能
- 不要调用已经加载到上下文中的技能
</usage>

<available_skills>

<skill>
<name>pdf</name>
<description>全面的PDF操作工具包...</description>
<location>project</location>
</skill>

</available_skills>
<!-- SKILLS_TABLE_END -->

</skills_system>
```

#### 3.3.3 Claude Code中的使用
当Claude Code加载包含上述AGENTS.md的项目时：

1. **技能发现**：Claude会看到`pdf`技能可用
2. **技能调用**：用户请求PDF处理时，Claude执行`Bash("openskills read pdf")`
3. **技能加载**：OpenSkills读取并输出SKILL.md的完整内容
4. **任务执行**：Claude按照技能说明处理PDF文件

## 四、高级使用场景

### 4.1 私有技能管理
```bash
# 从私有Git仓库安装
openskills install git@github.com:your-org/private-skills.git

# 从本地路径安装
openskills install ./my-local-skills/pdf-expert

# 使用符号链接进行开发
ln -s ~/dev/my-skill .claude/skills/my-skill
```

### 4.2 多代理环境配置
对于同时使用Claude Code和其他AI代理（Cursor、Windsurf、Aider）的用户：

```bash
# 使用通用模式安装到.agent/skills/
openskills install anthropics/skills --universal

# 这样不会与Claude Code的原生插件冲突
# 所有代理都可以通过AGENTS.md访问这些技能
```

### 4.3 技能开发工作流
```bash
# 1. 创建技能结构
my-skill/
├── SKILL.md
├── references/
│   └── api-guide.md
├── scripts/
│   └── process.py
└── assets/
    └── template.json

# 2. 本地测试
openskills install ./my-skill
openskills read my-skill

# 3. 发布到GitHub
git push origin main

# 4. 团队共享
openskills install your-org/my-skill
```

## 五、技术实现细节

### 5.1 TypeScript到命令行的转换
OpenSkills本身是一个TypeScript项目，通过以下技术栈实现命令行工具：

- **tsup**: TypeScript打包工具，编译为JavaScript
- **Commander**: 专业的命令行参数解析库
- **Node.js**: 运行时环境，执行编译后的代码
- **npm**: 包管理和命令注册

### 5.2 技能搜索优先级
OpenSkills按照以下优先级搜索技能：
1. `./.agent/skills/` (项目通用)
2. `~/.agent/skills/` (全局通用)
3. `./.claude/skills/` (项目)
4. `~/.claude/skills/` (全局)

### 5.3 技能格式规范
每个技能必须包含：
```markdown
---
name: skill-name
description: 技能描述
---

# 技能名称

## 使用场景
当用户要求...时使用此技能

## 操作步骤
1. 第一步说明
2. 第二步说明
3. ...

## 资源引用
- 参考文件: references/guide.md
- 脚本文件: scripts/process.py
- 模板文件: assets/template.json
```

## 六、实际案例：PDF处理技能

### 6.1 技能安装
```bash
# 安装PDF处理技能
openskills install anthropics/skills
# 选择pdf技能安装
```

### 6.2 在Claude Code中使用
```bash
# Claude Code会自动检测到技能
# 用户: "请提取这个PDF文件中的表格数据"

# Claude执行:
Bash("openskills read pdf")

# 输出:
Loading: pdf
Base directory: /path/to/.claude/skills/pdf

# PDF技能说明开始
---
name: pdf
description: 全面的PDF操作工具包...
---

# PDF技能说明

当用户要求处理PDF文件时：

1. 安装依赖: pip install pypdf2 pdfplumber
2. 使用scripts/extract_tables.py提取表格
3. 参考references/pdf-best-practices.md了解最佳实践
...
```

### 6.3 技能效果
- **效率提升**: 无需重复说明PDF处理步骤
- **一致性**: 每次处理都遵循相同的最佳实践
- **可维护性**: 技能更新后所有用户自动受益

## 七、总结与展望

### 7.1 OpenSkills的核心优势
1. **完全兼容**: 与Claude Code原生技能系统100%兼容
2. **灵活扩展**: 支持任意Git仓库、本地路径、私有仓库
3. **开发友好**: 支持符号链接、本地测试、版本控制
4. **跨平台**: 支持所有主流AI编程助手
5. **社区驱动**: 开源项目，持续改进

### 7.2 对开发者的价值
- **技能共享**: 团队可以共享自定义技能
- **知识沉淀**: 将最佳实践固化为可重用的技能
- **效率提升**: 减少重复的提示词编写
- **质量控制**: 确保任务执行的一致性和正确性

### 7.3 未来发展方向
1. **技能市场**: 建立社区驱动的技能市场
2. **技能版本管理**: 支持技能版本控制和升级
3. **技能组合**: 支持技能间的组合和依赖
4. **性能优化**: 提高技能加载和执行效率

## 结语

OpenSkills项目为Claude Code用户打开了一扇新的大门，让技能系统从封闭走向开放，从受限走向自由。通过将TypeScript的技术优势与命令行工具的实用性相结合，OpenSkills不仅实现了技术上的创新，更重要的是为AI编程助手的生态系统建设提供了可扩展、可维护的解决方案。

无论你是个人开发者、团队负责人，还是企业用户，OpenSkills都能帮助你更好地利用Claude Code的潜力，将重复性工作转化为可重用的技能，让AI真正成为你的编程伙伴。

**立即开始**：
```bash
npm install -g openskills
openskills install anthropics/skills
openskills sync
```

让你的Claude Code获得超能力，开启高效编程的新篇章！